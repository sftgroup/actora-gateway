// ---------------------------------------------------------------------------
// Actora Gateway — /internal/v1/usage/record（G3 内部契约）
// ---------------------------------------------------------------------------
// usage_logs 是 G3 独占表，本端点是它的唯一 HTTP 写入口（只追加事件）。
//
// 事件语义：
//   · 允许异步消费：成功写入后立即返回 202 Accepted，下游汇总（G4）自行读取；
//   · 必须带 Idempotency-Key（缺省回退 X-Request-Id）：同键同体重复上报返回
//     202 + X-Idempotent-Replay，且不会重复追加（幂等占位与 INSERT 在同一事务内，
//     落库见 migration 108）；
//   · 同键异体返回 409 IDEMPOTENCY_MISMATCH，不产生副作用。
//
// 额度 / 计费口径归 G4：本端点只追加事件，不扣配额、不结算。
// ---------------------------------------------------------------------------

import { Router, Request, Response } from 'express'
import { internalError, internalGuard, requestIdOf } from './internal-guard'
import {
  IdempotencyMismatchError,
  runIdempotent,
  type SqlClient,
} from '../services/internal-idempotency'
import { insertUsageLog, type RecordUsageParams } from '../services/usage'

const router = Router()
router.use(internalGuard)

const USAGE_RECORD_PATH = '/internal/v1/usage/record'
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

class InvalidUsage extends Error {}

function bodyOf(req: Request): Record<string, unknown> {
  return req.body && typeof req.body === 'object' && !Array.isArray(req.body)
    ? (req.body as Record<string, unknown>)
    : {}
}

function optionalNonNegInt(value: unknown, name: string): number | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new InvalidUsage(`${name} must be a non-negative integer`)
  }
  return value
}

function optionalAgentId(value: unknown): number | null | undefined {
  if (value === undefined || value === null) return value === null ? null : undefined
  const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value
  if (typeof n !== 'number' || !Number.isSafeInteger(n)) {
    throw new InvalidUsage('agentId must be an integer')
  }
  return n
}

function optionalUuid(value: unknown, name: string): string | null | undefined {
  if (value === undefined || value === null) return value === null ? null : undefined
  if (typeof value !== 'string' || !UUID_RE.test(value)) {
    throw new InvalidUsage(`${name} must be a UUID`)
  }
  return value
}

function optionalModel(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string' || value.length > 128) {
    throw new InvalidUsage('model must be a string (max 128 chars)')
  }
  return value
}

function readParams(body: Record<string, unknown>): RecordUsageParams {
  const tenantId = typeof body.tenantId === 'string' ? body.tenantId.trim() : ''
  if (!UUID_RE.test(tenantId)) throw new InvalidUsage('tenantId must be a UUID')

  const keySource = typeof body.keySource === 'string' ? body.keySource.trim() : ''
  if (!keySource || keySource.length > 32) {
    throw new InvalidUsage('keySource is required (max 32 chars)')
  }

  return {
    tenantId,
    keySource,
    model: optionalModel(body.model),
    tokensPrompt: optionalNonNegInt(body.tokensPrompt, 'tokensPrompt'),
    tokensCompletion: optionalNonNegInt(body.tokensCompletion, 'tokensCompletion'),
    tokensTotal: optionalNonNegInt(body.tokensTotal, 'tokensTotal'),
    toolCalls: optionalNonNegInt(body.toolCalls, 'toolCalls'),
    agentId: optionalAgentId(body.agentId),
    platformKeyId: optionalUuid(body.platformKeyId, 'platformKeyId'),
    tenantKeyId: optionalUuid(body.tenantKeyId, 'tenantKeyId'),
  }
}

// POST /internal/v1/usage/record — 追加一条用量事件（幂等）
router.post('/record', async (req: Request, res: Response) => {
  const headerKey = String(req.headers['idempotency-key'] || '').trim()
  // G1 §4：写端点缺 Idempotency-Key 时回退 X-Request-Id；两者都没有才 400。
  const idempotencyKey = headerKey || requestIdOf(res)
  if (!idempotencyKey) {
    internalError(
      res,
      400,
      'IDEMPOTENCY_KEY_REQUIRED',
      'Idempotency-Key header is required',
      false,
    )
    return
  }
  if (idempotencyKey.length > 200) {
    internalError(res, 400, 'INVALID_REQUEST', 'Idempotency-Key is too long', false)
    return
  }

  let params: RecordUsageParams
  try {
    params = readParams(bodyOf(req))
  } catch (err) {
    if (err instanceof InvalidUsage) {
      internalError(res, 400, 'INVALID_REQUEST', err.message, false)
      return
    }
    throw err
  }

  // 幂等作用域 = 端点路径（不含调用方/IP：容器重建或代理变更后同键仍应去重）。
  // caller 只进审计日志，不参与去重。
  const caller = String(req.headers['x-u3-client'] || req.ip || 'internal').slice(0, 80)
  const scope = `POST ${USAGE_RECORD_PATH}`

  try {
    const result = await runIdempotent({
      scope,
      key: idempotencyKey,
      payload: params,
      execute: async (client: SqlClient) => {
        await insertUsageLog(client, params)
        // 202：事件已接收；汇总与计费由下游（G4）异步读取，不在本端点结算。
        // 幂等键 ≠ 执行事件 id：字段名如实反映，避免下游误当作 executionId 关联。
        return { statusCode: 202, response: { accepted: true, idempotencyKey } }
      },
    })

    res.setHeader('Idempotency-Key', idempotencyKey)
    if (result.replay) res.setHeader('X-Idempotent-Replay', 'true')
    res.status(result.statusCode).json(result.response ?? { accepted: true })
  } catch (err) {
    if (err instanceof IdempotencyMismatchError) {
      internalError(
        res,
        409,
        'IDEMPOTENCY_MISMATCH',
        'Idempotency-Key was reused with a different request body',
        false,
      )
      return
    }
    console.warn(
      `[internal-usage] record failed caller=${caller} requestId=${requestIdOf(res)}: ` +
        (err as Error).message,
    )
    // 事务已回滚（幂等占位一并释放），调用方按 G1 §3 可安全重试。
    internalError(
      res,
      503,
      'DEPENDENCY_UNAVAILABLE',
      'usage store is temporarily unavailable',
      true,
    )
  }
})

export default router
