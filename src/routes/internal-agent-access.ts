// ---------------------------------------------------------------------------
// Actora Gateway — G2 内部契约端点（/internal/v1）
// ---------------------------------------------------------------------------
// 目的：让 U3（协议/MCP 单元）通过 HTTP 权威判定准入，而不是复制判定逻辑。
//
// 三个模块级端点（每个端点内按 fn 选择该模块导出的函数）：
//   POST /internal/v1/agent-access         services/agent-access.ts
//   POST /internal/v1/subscription-access  services/subscription-access.ts
//   POST /internal/v1/free-agent           services/free-agent.ts
// 路径与 U3 `entries/u3-http-clients/contracts.ts` 的 LIVE_MODULE_ENDPOINTS 一致。
//
// P4-1 注册表目标路径（同样由本文件提供，U1 挂载后由 U0 按前缀代理）：
//   POST /internal/v1/agents/owned         fn=listOwnedAgentIds
//   POST /internal/v1/agents/access        fn=resolveAgentAccess
//   POST /internal/v1/agents/free          fn=isFreeAgent
// body 仍是 { fn, args }（U3 客户端原样发送）；每条专用路径钉死一个 fn，
// 其余 fn 一律 400，避免把 5 个 fn 摊到 3 条专用路径上放宽鉴权面。
//
// 契约：
//   · 入参出参与服务函数签名 1:1：body = { fn, args }，args 字段名即函数形参名；
//   · 成功返回 { ok, data, error: null, etag, updatedAt }；
//   · 只读、幂等：本文件不写任何表，也不缓存（缓存属第 2 轮）；
//   · 读语义的否定结果是权威结论：granted=false / false 一律 200 + 真实结果，
//     不用 403 表达「无权限」，避免 U3 把「无权限 / 令牌错 / 下游挂了」混为一谈；
//   · 异常路径：参数 400 INVALID_REQUEST / Agent 不存在 404 NOT_FOUND /
//     下游失败 503 DEPENDENCY_UNAVAILABLE，禁止把失败吞成 200 + 空 data；
//   · etag / updatedAt 为第 2 轮缓存预留：本轮只回传，不消费 If-None-Match。
//
// 鉴权：X-Internal-Token + X-Request-Id，统一走 routes/internal-guard.ts
// （INTERNAL_API_TOKEN → ORCHESTRATE_TOKEN → CONVERSATION_SERVICE_TOKEN）。
// ---------------------------------------------------------------------------

import { Router, Request, Response } from 'express'
import { createHash } from 'node:crypto'
import { getPool } from '../lib/db'
import { normalizeChain, type ChainKey } from '../services/chain-config'
import { internalError, internalGuard } from './internal-guard'
import {
  resolveAgentAccess,
  canAccessAgent,
  filterAccessibleAgents,
  listOwnedAgentIds,
  resolveAccessSubject,
} from '../services/agent-access'
import { hasSubscriptionAccess } from '../services/subscription-access'
import { isFreeAgent } from '../services/free-agent'

const router = Router()

// 守卫逐路由挂载，不用 router.use：本 router 挂在 /internal/v1 整前缀，
// 全局 use 会先于 G3/G4/G5 的子前缀 router 拦截其请求。

// ── 统一响应 ──────────────────────────────────────────────────────────────

/** 入参不合法（400），与下游失败（503）区分。 */
class InvalidArgument extends Error {}

function etagFor(data: unknown): string {
  const payload = JSON.stringify(data) ?? 'null'
  return `"${createHash('sha256').update(payload).digest('hex')}"`
}

function sendOk(res: Response, data: unknown): void {
  const etag = etagFor(data)
  res.setHeader('ETag', etag)
  res.setHeader('Cache-Control', 'no-store')
  res.status(200).json({ ok: true, data, error: null, etag, updatedAt: null })
}

// ── 入参解析 ──────────────────────────────────────────────────────────────

function asObject(value: unknown, name: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new InvalidArgument(`${name} must be an object`)
  }
  return value as Record<string, unknown>
}

function readCall(req: Request): { fn: string; args: Record<string, unknown> } {
  const body = asObject(req.body ?? {}, 'body')
  const fn = body.fn
  if (typeof fn !== 'string' || !fn) throw new InvalidArgument('fn is required')
  const args = body.args === undefined ? {} : asObject(body.args, 'args')
  return { fn, args }
}

function reqStr(args: Record<string, unknown>, key: string): string {
  const value = args[key]
  if (typeof value !== 'string') throw new InvalidArgument(`${key} must be a string`)
  return value
}

function optStr(args: Record<string, unknown>, key: string): string | undefined {
  const value = args[key]
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') throw new InvalidArgument(`${key} must be a string`)
  return value
}

function reqInt(args: Record<string, unknown>, key: string): number {
  const value = args[key]
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw new InvalidArgument(`${key} must be an integer`)
  }
  return value
}

function reqChain(args: Record<string, unknown>, key: string): ChainKey {
  const chain = optChain(args, key)
  if (!chain) throw new InvalidArgument(`${key} is required`)
  return chain
}

function optChain(args: Record<string, unknown>, key: string): ChainKey | undefined {
  const value = args[key]
  if (value === undefined || value === null || value === '') return undefined
  const chain = normalizeChain(value)
  if (!chain) throw new InvalidArgument(`${key} must be one of sepolia|bsc|ethereum|base`)
  return chain
}

// ── 404：Agent 是否存在（只读；不改判定逻辑）──────────────────────────────

async function agentExists(agentId: number): Promise<boolean> {
  const { rows } = await getPool().query('SELECT 1 FROM agents WHERE id = $1 LIMIT 1', [agentId])
  return rows.length > 0
}

async function requireAgent(res: Response, agentId: number): Promise<boolean> {
  if (await agentExists(agentId)) return true
  internalError(res, 404, 'NOT_FOUND', `agent ${agentId} not found`, false)
  return false
}

/** 统一异常分流：参数错误 400，其余（DB / 链 / 支付引擎）一律 503。 */
function handleFailure(res: Response, err: unknown): void {
  if (err instanceof InvalidArgument) {
    internalError(res, 400, 'INVALID_REQUEST', err.message, false)
    return
  }
  const message = err instanceof Error ? err.message : String(err)
  internalError(res, 503, 'DEPENDENCY_UNAVAILABLE', message, true)
}

// ── POST /internal/v1/agent-access ────────────────────────────────────────
// fn: resolveAgentAccess | canAccessAgent | filterAccessibleAgents |
//     listOwnedAgentIds | resolveAccessSubject

async function handleAgentAccess(req: Request, res: Response): Promise<void> {
  try {
    const { fn, args } = readCall(req)

    switch (fn) {
      case 'resolveAgentAccess': {
        const subscriber = reqStr(args, 'subscriber')
        const agentId = reqInt(args, 'agentId')
        const chain = optChain(args, 'chain')
        if (!(await requireAgent(res, agentId))) return

        const result = chain
          ? await resolveAgentAccess(subscriber, agentId, chain)
          : await resolveAgentAccess(subscriber, agentId)
        // 读语义：granted=false 是权威结论，不是 HTTP 错误。
        sendOk(res, result)
        return
      }

      case 'canAccessAgent': {
        const subscriber = reqStr(args, 'subscriber')
        const agentId = reqInt(args, 'agentId')
        const chain = optChain(args, 'chain')
        if (!(await requireAgent(res, agentId))) return

        const granted = chain
          ? await canAccessAgent(subscriber, agentId, chain)
          : await canAccessAgent(subscriber, agentId)
        sendOk(res, granted)
        return
      }

      case 'filterAccessibleAgents': {
        const subscriber = reqStr(args, 'subscriber')
        const candidates = args.candidates
        if (!Array.isArray(candidates)) throw new InvalidArgument('candidates must be an array')
        const chain = optChain(args, 'chain')

        type Candidate = { id: number; owner?: string | null }
        const result = chain
          ? await filterAccessibleAgents(subscriber, candidates as Candidate[], chain)
          : await filterAccessibleAgents(subscriber, candidates as Candidate[])
        sendOk(res, result)
        return
      }

      case 'listOwnedAgentIds': {
        const chain = reqChain(args, 'chain')
        const owner = reqStr(args, 'owner')
        sendOk(res, await listOwnedAgentIds(chain, owner))
        return
      }

      case 'resolveAccessSubject': {
        const walletAddress = reqStr(args, 'walletAddress')
        const kind = optStr(args, 'kind')
        const endUserId = optStr(args, 'endUserId')
        sendOk(res, resolveAccessSubject(walletAddress, kind, endUserId))
        return
      }

      default:
        internalError(res, 400, 'INVALID_REQUEST', `unsupported fn: ${fn}`, false)
    }
  } catch (err) {
    handleFailure(res, err)
  }
}

// ── POST /internal/v1/subscription-access ─────────────────────────────────
// fn: hasSubscriptionAccess

async function handleSubscriptionAccess(req: Request, res: Response): Promise<void> {
  try {
    const { fn, args } = readCall(req)
    if (fn !== 'hasSubscriptionAccess') {
      internalError(res, 400, 'INVALID_REQUEST', `unsupported fn: ${fn}`, false)
      return
    }

    const subscriber = reqStr(args, 'subscriber')
    const agentId = reqInt(args, 'agentId')
    const chain = optChain(args, 'chain')
    if (!(await requireAgent(res, agentId))) return

    const granted = chain
      ? await hasSubscriptionAccess(subscriber, agentId, chain)
      : await hasSubscriptionAccess(subscriber, agentId)
    // 读语义：false 是权威结论，返回 200，由 U3 自行分支。
    sendOk(res, granted)
  } catch (err) {
    handleFailure(res, err)
  }
}

// ── POST /internal/v1/free-agent ──────────────────────────────────────────
// fn: isFreeAgent
// 注意：false 是「付费 Agent」的有效分类结果，不是无权限，故回 200 + false。

async function handleFreeAgent(req: Request, res: Response): Promise<void> {
  try {
    const { fn, args } = readCall(req)
    if (fn !== 'isFreeAgent') {
      internalError(res, 400, 'INVALID_REQUEST', `unsupported fn: ${fn}`, false)
      return
    }

    const agentId = reqInt(args, 'agentId')
    // chain 必须在这里收敛：非法值漏到下游只会变成 503，掩盖调用方错误。
    const chain = reqChain(args, 'chain')
    if (!(await requireAgent(res, agentId))) return

    sendOk(res, await isFreeAgent(agentId, chain))
  } catch (err) {
    handleFailure(res, err)
  }
}

// ── 注册 ──────────────────────────────────────────────────────────────────
// 模块级端点（U3 当前 LIVE_MODULE_ENDPOINTS）：路径与语义保持不变。
router.post('/agent-access', internalGuard, handleAgentAccess)
router.post('/subscription-access', internalGuard, handleSubscriptionAccess)
router.post('/free-agent', internalGuard, handleFreeAgent)

/** 专用路径钉死单个 fn：fn 不符 → 400（复用统一错误体，不放宽鉴权面）。 */
function pinned(fn: string, handler: (req: Request, res: Response) => Promise<void>) {
  return async (req: Request, res: Response): Promise<void> => {
    const body = req.body
    const called = body && typeof body === 'object' && !Array.isArray(body)
      ? (body as Record<string, unknown>).fn
      : undefined
    if (called !== fn) {
      internalError(res, 400, 'INVALID_REQUEST', `unsupported fn: ${String(called)}`, false)
      return
    }
    await handler(req, res)
  }
}

// 注册表目标路径（P4-1 / INTERNAL_API.md §6 #1-#3）。
router.post('/agents/owned', internalGuard, pinned('listOwnedAgentIds', handleAgentAccess))
router.post('/agents/access', internalGuard, pinned('resolveAgentAccess', handleAgentAccess))
router.post('/agents/free', internalGuard, pinned('isFreeAgent', handleFreeAgent))

export default router
