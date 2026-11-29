// ---------------------------------------------------------------------------
// Actora Gateway — /internal/v1/claim-codes（G2 内部契约）
// ---------------------------------------------------------------------------
// 供同单元（U1 内 G4）与后续独立单元（U2 的 fiat-webhook）通过 HTTP 调用
// 领取码的创建与核销。语义沿用 services/claim-codes.ts：
//   · create：同一 sessionId 已发过未过期码时不重复生成（返回空 code）；
//   · consume：事务内 SELECT ... FOR UPDATE 去重，无可用码返回 null。
// 三点均为副作用端点、不可安全重试（idempotency=none，见注册表）。
// ---------------------------------------------------------------------------

import { Router, Request, Response } from 'express'
import {
  consumeClaimByCode,
  consumeClaimBySession,
  createClaim,
  type ClaimPurpose,
} from '../services/claim-codes'
import { internalError, internalGuard } from './internal-guard'

const router = Router()
router.use(internalGuard)

const PURPOSES: ClaimPurpose[] = ['tenant-plan', 'agent-subscription', 'pack']

function bodyOf(req: Request): Record<string, unknown> {
  return req.body && typeof req.body === 'object' && !Array.isArray(req.body)
    ? (req.body as Record<string, unknown>)
    : {}
}

function requiredString(value: unknown, maxLength: number): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!trimmed || trimmed.length > maxLength) return null
  return trimmed
}

function optionalString(value: unknown, maxLength: number): string | null | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string' || value.length > maxLength) return null
  return value
}

// POST /internal/v1/claim-codes — 创建领取码
router.post('/', async (req: Request, res: Response) => {
  const body = bodyOf(req)

  const tenantId = requiredString(body.tenantId, 64)
  if (!tenantId) {
    internalError(res, 400, 'INVALID_REQUEST', 'tenantId is required (max 64 chars)', false)
    return
  }

  const email = requiredString(body.email, 320)
  if (!email) {
    internalError(res, 400, 'INVALID_REQUEST', 'email is required (max 320 chars)', false)
    return
  }

  const purpose =
    typeof body.purpose === 'string' && (PURPOSES as string[]).includes(body.purpose)
      ? (body.purpose as ClaimPurpose)
      : null
  if (!purpose) {
    internalError(res, 400, 'INVALID_REQUEST', `purpose must be one of ${PURPOSES.join(' | ')}`, false)
    return
  }

  const sessionId = optionalString(body.sessionId, 200)
  const chain = optionalString(body.chain, 16)
  if (sessionId === null || chain === null) {
    internalError(res, 400, 'INVALID_REQUEST', 'sessionId/chain are invalid', false)
    return
  }

  let agentId: number | null | undefined
  if (body.agentId !== undefined && body.agentId !== null) {
    const n = Number(body.agentId)
    if (!Number.isInteger(n)) {
      internalError(res, 400, 'INVALID_REQUEST', 'agentId must be an integer', false)
      return
    }
    agentId = n
  }

  try {
    const result = await createClaim({
      tenantId,
      email,
      purpose,
      sessionId,
      agentId,
      chain,
    })
    res.json(result)
  } catch (err) {
    console.warn(`[internal-claim-codes] create failed: ${(err as Error).message}`)
    internalError(res, 503, 'DEPENDENCY_UNAVAILABLE', 'claim code creation dependency unavailable', true)
  }
})

// POST /internal/v1/claim-codes/consume-session — 按 Stripe session 核销
router.post('/consume-session', async (req: Request, res: Response) => {
  const body = bodyOf(req)
  const sessionId = requiredString(body.sessionId, 200)
  if (!sessionId) {
    internalError(res, 400, 'INVALID_REQUEST', 'sessionId is required (max 200 chars)', false)
    return
  }

  try {
    const claim = await consumeClaimBySession(sessionId)
    res.json({ claim })
  } catch (err) {
    console.warn(`[internal-claim-codes] consume-session failed: ${(err as Error).message}`)
    internalError(res, 503, 'DEPENDENCY_UNAVAILABLE', 'claim code consumption dependency unavailable', true)
  }
})

// POST /internal/v1/claim-codes/consume-code — 按一次性 code 核销
router.post('/consume-code', async (req: Request, res: Response) => {
  const body = bodyOf(req)
  const code = requiredString(body.code, 200)
  if (!code) {
    internalError(res, 400, 'INVALID_REQUEST', 'code is required (max 200 chars)', false)
    return
  }

  try {
    const claim = await consumeClaimByCode(code)
    res.json({ claim })
  } catch (err) {
    console.warn(`[internal-claim-codes] consume-code failed: ${(err as Error).message}`)
    internalError(res, 503, 'DEPENDENCY_UNAVAILABLE', 'claim code consumption dependency unavailable', true)
  }
})

export default router
