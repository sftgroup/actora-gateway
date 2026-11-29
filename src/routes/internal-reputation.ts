// ---------------------------------------------------------------------------
// Actora Gateway — /internal/v1/reputation（G5 内部契约）
// ---------------------------------------------------------------------------
// 只读链上声誉（PaymentReputationOracle / canonical ReputationRegistry）。
// 与既有 read* 的「失败归一为空」不同，本契约为超时 / 未部署 / RPC 失败返回
// 明确错误码，便于 U3 区分「暂无数据」与「读链失败」。
// 不改变任何声誉计算口径，也不写链。
// ---------------------------------------------------------------------------

import { Router, Request, Response } from 'express'
import type { Address } from 'viem'
import { normalizeChain } from '../services/chain-config'
import type { ChainKey } from '../services/chain-config'
import {
  ReputationReadError,
  readCanonicalClientsStrict,
  readCanonicalSummaryStrict,
  readOracleReputation,
  readOracleReputationStrict,
} from '../services/reputation-chain'
import { internalError, internalGuard } from './internal-guard'

const router = Router()
router.use(internalGuard)

const READ_TIMEOUT_MS = 3000
/** 单次 multicall 的客户端地址上限：超过则拒绝，避免内部调用打爆 RPC。 */
const MAX_CLIENT_ADDRESSES = 50

function parseAgentId(raw: unknown): number | null {
  const v = String(raw ?? '').trim()
  if (!/^\d+$/.test(v)) return null
  const n = Number(v)
  return Number.isSafeInteger(n) ? n : null
}

type ParsedAddresses =
  | { ok: true; addresses: string[] }
  | { ok: false; reason: 'invalid' | 'too_many' }

/** clientAddresses：支持逗号分隔或重复 query；区分非法地址与超限。 */
function parseAddresses(raw: unknown): ParsedAddresses {
  const list = Array.isArray(raw)
    ? raw
    : typeof raw === 'string'
      ? raw.split(',')
      : []
  const out = list.map((v) => String(v).trim()).filter(Boolean)
  if (out.length > MAX_CLIENT_ADDRESSES) return { ok: false, reason: 'too_many' }
  if (out.some((a) => !/^0x[0-9a-fA-F]{40}$/.test(a))) return { ok: false, reason: 'invalid' }
  return { ok: true, addresses: out }
}

function failReputation(res: Response, err: unknown): void {
  // 固定文案，不把底层 RPC 文本回给调用方（viem 的 HttpRequestError 常含带 key 的 URL）。
  // 细节只记服务端日志，且只记类型/原因，不记原文。
  if (err instanceof ReputationReadError) {
    console.warn('[internal-reputation] read failed', { reason: err.reason, name: err.name })
    switch (err.reason) {
      case 'not_deployed':
        internalError(res, 503, 'REPUTATION_NOT_DEPLOYED', 'reputation contract not deployed', false)
        return
      case 'timeout':
        internalError(res, 504, 'REPUTATION_READ_TIMEOUT', 'reputation read timed out', true)
        return
      default:
        internalError(res, 502, 'REPUTATION_READ_FAILED', 'reputation read failed', true)
        return
    }
  }
  console.warn('[internal-reputation] unexpected read failure', {
    name: (err as Error)?.name ?? typeof err,
  })
  internalError(res, 500, 'INTERNAL_ERROR', 'unexpected reputation read failure', true)
}

function parseTarget(
  req: Request,
  res: Response,
): { chain: ChainKey; agentId: number } | null {
  // 声誉是跨链数据：chain 必须显式传入，禁止静默回落到默认链。
  const rawChain = typeof req.query.chain === 'string' ? req.query.chain.trim() : ''
  if (!rawChain) {
    internalError(res, 400, 'INVALID_REQUEST', 'chain is required (no default fallback)', false)
    return null
  }
  const chain = normalizeChain(rawChain)
  if (!chain) {
    internalError(res, 400, 'INVALID_REQUEST', 'invalid chain', false)
    return null
  }
  const agentId = parseAgentId(req.query.agentId)
  if (agentId === null) {
    internalError(res, 400, 'INVALID_REQUEST', 'agentId must be a non-negative integer', false)
    return null
  }
  return { chain, agentId }
}

// GET /internal/v1/reputation/oracle?chain=&agentId=
router.get('/oracle', async (req: Request, res: Response) => {
  const target = parseTarget(req, res)
  if (!target) return

  try {
    const rep = await readOracleReputationStrict(target.chain, target.agentId, READ_TIMEOUT_MS)
    res.json({
      chain: target.chain,
      agentId: target.agentId,
      weight: rep.weight.toString(),
      settledCount: rep.settledCount.toString(),
    })
  } catch (err) {
    failReputation(res, err)
  }
})

// GET /internal/v1/reputation/summary?chain=&agentId=&clientAddresses=&tag1=&tag2=
// clientAddresses 缺省时先读 getClients（与 MCP 信誉透镜口径一致）。
router.get('/summary', async (req: Request, res: Response) => {
  const target = parseTarget(req, res)
  if (!target) return

  const tag1 = typeof req.query.tag1 === 'string' ? req.query.tag1 : ''
  const tag2 = typeof req.query.tag2 === 'string' ? req.query.tag2 : ''

  let clients: string[]
  if (req.query.clientAddresses !== undefined) {
    const parsed = parseAddresses(req.query.clientAddresses)
    if (!parsed.ok) {
      internalError(
        res,
        400,
        'INVALID_REQUEST',
        parsed.reason === 'too_many'
          ? `too many client addresses (max ${MAX_CLIENT_ADDRESSES})`
          : 'invalid address',
        false,
      )
      return
    }
    clients = parsed.addresses
  } else {
    try {
      clients = await readCanonicalClientsStrict(target.chain, target.agentId, READ_TIMEOUT_MS)
    } catch (err) {
      failReputation(res, err)
      return
    }
  }

  try {
    const summary = await readCanonicalSummaryStrict(
      target.chain,
      target.agentId,
      clients as Address[],
      tag1,
      tag2,
      READ_TIMEOUT_MS,
    )
    res.json({
      chain: target.chain,
      agentId: target.agentId,
      clients,
      summary: summary
        ? {
            count: summary.count,
            value: summary.value.toString(),
            valueDecimals: summary.valueDecimals,
          }
        : null,
    })
  } catch (err) {
    failReputation(res, err)
  }
})

// GET /internal/v1/reputation/clients?chain=&agentId=
router.get('/clients', async (req: Request, res: Response) => {
  const target = parseTarget(req, res)
  if (!target) return

  try {
    const clients = await readCanonicalClientsStrict(target.chain, target.agentId, READ_TIMEOUT_MS)
    res.json({ chain: target.chain, agentId: target.agentId, clients })
  } catch (err) {
    failReputation(res, err)
  }
})

// POST /internal/v1/reputation/oracle-read
// P6-2 G-6：G3（a2a/ranking）宽松读取，未部署 / 超时 / RPC 失败返回 null（不抛 5xx）。
// 用 POST 以匹配远程客户端 callInternal 的 path 精确匹配与 body 传参。
router.post('/oracle-read', async (req: Request, res: Response) => {
  const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body)
    ? (req.body as Record<string, unknown>)
    : {}
  const rawChain = typeof body.chain === 'string' ? body.chain.trim() : ''
  if (!rawChain) {
    internalError(res, 400, 'INVALID_REQUEST', 'chain is required (no default fallback)', false)
    return
  }
  const chain = normalizeChain(rawChain)
  if (!chain) {
    internalError(res, 400, 'INVALID_REQUEST', 'invalid chain', false)
    return
  }
  const agentId = body.agentId
  if (typeof agentId !== 'number' || !Number.isSafeInteger(agentId) || agentId < 0) {
    internalError(res, 400, 'INVALID_REQUEST', 'agentId must be a non-negative integer', false)
    return
  }

  const rep = await readOracleReputation(chain, agentId)
  res.json({
    chain,
    agentId,
    reputation: rep ? { weight: rep.weight.toString(), settledCount: rep.settledCount.toString() } : null,
  })
})

export default router
