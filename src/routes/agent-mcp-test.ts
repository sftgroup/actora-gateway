// ---------------------------------------------------------------------------
// Actora Gateway — 「测试我的 Agent」（T4）
// ---------------------------------------------------------------------------
// POST /api/v1/agents/:chain/:agentId/mcp-test   仅 owner（JWT）
//
// 网关充当 MCP 客户端，代开发者对他的 MCP 端点发一次 JSON-RPC：
//   { method: 'tools/list' }                         → 拉工具列表
//   { method: 'tools/call', tool, arguments }        → 调用单个工具
// 回放「请求 / 响应」，供 Studio 的测试页展示。
//
// 端点来源：请求体 `endpoint` 覆盖（未上架时先测），否则取
// `agent_endpoints` 里 kind='mcp' 的主端点。端点做 SSRF 校验。
// ---------------------------------------------------------------------------

import { Router, Request, Response } from 'express'
import { authMiddleware } from '../middleware/auth'
import { getPool } from '../lib/db'
import { parseAgentChain, readAgentOwner } from '../services/agent-chain'
import { listAgentEndpoints } from '../services/agent-spec'
import { assertSafeSkillEndpoint } from './agent-mcp'
import { readFirstJsonRpc } from '../services/agent-listing-probe'
import { checkTenantQuota, estimateTokens } from '../services/tenant-quota'
import { recordUsage } from '../services/usage'
import { updateQuota } from '../middleware/rate-limiter'

const router = Router()

/** 上游响应体上限（字符数）：测试页只做回放，不承载大文件。 */
const MAX_BODY_CHARS = 100_000
const TIMEOUT_MS = 20_000
const TEST_METHODS = ['tools/list', 'tools/call'] as const

type TestMethod = (typeof TEST_METHODS)[number]

function fail(res: Response, status: number, code: string, message: string): void {
  res.status(status).json({ error: code, message })
}

function requesterWallet(req: Request): string {
  const tenant = (req as any).tenant
  const user = (req as any).user
  const raw = user?.walletAddress ?? user?.address ?? tenant?.walletAddress ?? ''
  return String(raw).toLowerCase()
}

/** 归属校验：中心化 agent 看 agents.owner；链上 agent 看链上 ownerOf。 */
async function isOwner(chain: string, agentId: number, wallet: string): Promise<boolean> {
  if (agentId < 0) {
    const { rows } = await getPool().query(
      `SELECT 1 FROM agents WHERE id = $1 AND source = 'central' AND LOWER(owner) = LOWER($2)`,
      [agentId, wallet],
    )
    return rows.length > 0
  }
  const owner = await readAgentOwner(chain as 'bsc' | 'ethereum' | 'base', BigInt(agentId))
  return Boolean(owner && owner.toLowerCase() === wallet)
}

/** 取该 agent 已登记的 MCP 主端点（没有则返回 null）。 */
async function registeredMcpEndpoint(chain: string, agentId: number): Promise<string | null> {
  const endpoints = await listAgentEndpoints(chain, agentId)
  const mcp = endpoints.filter((e) => e.kind === 'mcp' && e.url)
  const primary = mcp.find((e) => e.isPrimary) ?? mcp[0]
  return primary?.url ?? null
}

router.post('/:chain/:agentId/mcp-test', authMiddleware, async (req: Request, res: Response, next) => {
  try {
    const rawChain = String(req.params.chain).toLowerCase()
    const agentId = Number(req.params.agentId)
    // 负 ID 是中心化 agent（链下），链参数写 central；其余走 bsc / ethereum / base。
    const chain = rawChain === 'central' ? 'central' : parseAgentChain(rawChain)
    if (!chain || !Number.isInteger(agentId) || (chain === 'central' && agentId >= 0)) {
      fail(res, 400, 'INVALID_PARAMS', 'chain / agentId 不合法')
      return
    }
    const effectiveChain = agentId < 0 ? 'central' : chain

    const wallet = requesterWallet(req)
    if (!wallet) {
      fail(res, 401, 'UNAUTHORIZED', '需要登录钱包')
      return
    }
    if (!(await isOwner(chain, agentId, wallet))) {
      fail(res, 403, 'NOT_OWNER', '只有该 agent 的 owner 可以测试')
      return
    }

    const method = String(req.body?.method ?? 'tools/list') as TestMethod
    if (!TEST_METHODS.includes(method)) {
      fail(res, 400, 'INVALID_PARAMS', `method 必须是 ${TEST_METHODS.join(' | ')}`)
      return
    }

    const tool = typeof req.body?.tool === 'string' ? req.body.tool.trim() : ''
    if (method === 'tools/call' && !tool) {
      fail(res, 400, 'INVALID_PARAMS', 'tools/call 需要 tool 名称')
      return
    }

    const rawArgs = req.body?.arguments
    if (rawArgs !== undefined && (rawArgs === null || typeof rawArgs !== 'object' || Array.isArray(rawArgs))) {
      fail(res, 400, 'INVALID_PARAMS', 'arguments 必须是对象')
      return
    }

    // 端点：显式传入优先（尚未上架时先测），否则用已登记的 MCP 主端点。
    const override = typeof req.body?.endpoint === 'string' ? req.body.endpoint.trim() : ''
    const endpoint = override || (await registeredMcpEndpoint(effectiveChain, agentId))
    if (!endpoint) {
      fail(res, 400, 'NO_MCP_ENDPOINT', '该 agent 还没有 MCP 端点：请先在上架配置里填写端点，或本次显式传 endpoint')
      return
    }
    try {
      assertSafeSkillEndpoint(endpoint)
    } catch (err) {
      fail(res, 400, 'INVALID_ENDPOINT', (err as Error).message)
      return
    }

    // 配额预检（T5）：超限直接 429，不消耗上游调用。
    const tenant = (req as any).tenant
    if (tenant) {
      const exceeded = await checkTenantQuota(tenant.id, {
        quotaDaily: tenant.quotaDaily ?? 0,
        quotaMonthly: tenant.quotaMonthly ?? 0,
      })
      if (exceeded) {
        res.status(429).json({
          error: 'QUOTA_EXCEEDED',
          message: exceeded.limitType === 'daily_quota'
            ? 'Daily quota exceeded. Upgrade your plan or switch to BYOK mode.'
            : 'Monthly quota exceeded. Upgrade your plan or switch to BYOK mode.',
          limit: exceeded.limit,
          used: exceeded.used,
          limit_type: exceeded.limitType,
        })
        return
      }
    }

    const rpcId = Date.now()
    const rpcRequest = method === 'tools/call'
      ? { jsonrpc: '2.0', id: rpcId, method, params: { name: tool, arguments: rawArgs ?? {} } }
      : { jsonrpc: '2.0', id: rpcId, method, params: {} }

    const startedAt = Date.now()
    let upstreamStatus = 0
    let upstreamOk = false
    let payload: unknown = null
    try {
      const upstream = await fetch(endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
        body: JSON.stringify(rpcRequest),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      })
      upstreamStatus = upstream.status
      upstreamOk = upstream.ok
      payload = await readFirstJsonRpc(upstream)
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      const timedOut = err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')
      fail(res, timedOut ? 504 : 502, timedOut ? 'UPSTREAM_TIMEOUT' : 'UPSTREAM_ERROR', message)
      return
    }

    const latencyMs = Date.now() - startedAt
    const bodyText = payload === undefined || payload === null ? '' : JSON.stringify(payload)
    if (bodyText.length > MAX_BODY_CHARS) {
      fail(res, 413, 'RESPONSE_TOO_LARGE', `上游响应超过 ${MAX_BODY_CHARS} 字符`)
      return
    }

    const result = (payload as { result?: { tools?: unknown[]; content?: { type?: string; text?: string }[] } } | null)?.result

    // 计费（T5，按 token 口径）：MCP 代理没有上游 usage，按请求 + 响应载荷估算，
    // 记入 usage_logs(key_source='mcp_test') 并累加到日 / 月配额。
    const tokens = estimateTokens(JSON.stringify(rpcRequest), bodyText)
    if (tenant) {
      recordUsage({
        tenantId: tenant.id,
        keySource: 'mcp_test',
        model: 'mcp-proxy',
        tokensTotal: tokens,
        toolCalls: method === 'tools/call' ? 1 : 0,
        agentId,
      })
      void updateQuota(tenant.id, tokens).catch(() => { /* 配额累加失败不影响回放 */ })
    }

    res.json({
      chain: effectiveChain,
      agentId,
      endpoint,
      latencyMs,
      request: rpcRequest,
      response: {
        status: upstreamStatus,
        ok: upstreamOk,
        body: payload ?? null,
      },
      usage: { key_source: 'mcp_test', tokens },
      ...(method === 'tools/list' && Array.isArray(result?.tools) ? { tools: result?.tools } : {}),
      ...(method === 'tools/call' && result?.content?.[0]?.type === 'text' && typeof result.content[0].text === 'string'
        ? { text: result.content[0].text }
        : {}),
    })
  } catch (err) {
    next(err)
  }
})

export default router
