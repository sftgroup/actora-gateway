// ---------------------------------------------------------------------------
// Actora Gateway — Public Sandbox Trial Links (M3)
// ---------------------------------------------------------------------------
// 挂载于 /api/v1/trial（**不带** apiKeyAuth / authMiddleware）：token 即凭证。
// 开发者给内测用户一条不可猜的链接，对方无需登录即可调用自己的沙盒 Agent：
//
//   POST /:token  { method: 'tools/list' | 'tools/call', tool?, arguments? }
//
// 规则（D2 / M3）：
//   · tools/list 免费，只返回工具清单；
//   · tools/call 计 1 次，且目标工具必须声明 annotations.readOnlyHint = true；
//   · 每条链接固定 20 次、7 天过期、可撤销（sandbox_trial_links）；
//   · 沙盒一旦上线（superseded_by 非空）链接立即失效（410）；
//   · 试用调用记 source='trial'：不计入上线预检，但进入 M5 调用流水；
//   · 上游失败的调用退回次数，只对真正成功的 tools/call 计费。
// ---------------------------------------------------------------------------

import { Router, Request, Response } from 'express'
import { getPool } from '../lib/db'
import { callSandboxMcp, type SandboxMcpReply } from '../services/sandbox-probe'
import { recordSandboxRun } from '../services/sandbox-runs'

const router = Router()

/** 每条试用链接的调用上限（tools/call 计次）。 */
export const TRIAL_MAX_CALLS = 20
/** 链接有效期（天）。 */
export const TRIAL_TTL_DAYS = 7

const TRIAL_METHODS = ['tools/list', 'tools/call'] as const
type TrialMethod = (typeof TRIAL_METHODS)[number]

/** 试用代理的响应体上限：与只读自测一致，只做回放。 */
const MAX_TRIAL_RESPONSE_BYTES = 128 * 1024

/** token = randomBytes(24).toString('base64url')，32 字符。 */
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{16,128}$/

interface TrialRow {
  id: string | number
  max_calls: number
  used_calls: number
  expires_at: Date | string
  revoked_at: Date | string | null
  agent_id: number
  owner: string
  sandbox_state: Record<string, unknown> | null
  superseded_by: number | null
}

function isoString(value: unknown): string | null {
  if (!value) return null
  return value instanceof Date ? value.toISOString() : String(value)
}

function expired(value: Date | string): boolean {
  const ts = value instanceof Date ? value.getTime() : new Date(value).getTime()
  return Number.isFinite(ts) && ts <= Date.now()
}

function upstreamFail(res: Response, reply: SandboxMcpReply): void {
  const status =
    reply.errorCode === 'connect_failed'
      ? 504
      : reply.errorCode === 'http_error' || reply.errorCode === 'not_mcp'
        ? 502
        : 400
  res.status(status).json({
    error: reply.errorCode ?? 'UPSTREAM_ERROR',
    message: reply.errorDetail ?? 'upstream request failed',
    upstreamStatus: reply.status ?? null,
  })
}

function trialError(res: Response, status: number, error: string, message: string, extra: Record<string, unknown> = {}): void {
  res.status(status).json({ error, message, ...extra })
}

router.post('/:token', async (req: Request, res: Response) => {
  const token = String(req.params.token ?? '')
  if (!TOKEN_PATTERN.test(token)) {
    trialError(res, 404, 'TRIAL_NOT_FOUND', 'trial link does not exist')
    return
  }

  const pool = getPool()
  const { rows } = await pool.query(
    `SELECT l.id, l.max_calls, l.used_calls, l.expires_at, l.revoked_at,
            a.id AS agent_id, a.owner, a.sandbox_state, a.superseded_by
       FROM sandbox_trial_links l
       JOIN agents a ON a.id = l.sandbox_agent_id
                    AND a.chain = 'sandbox' AND a.source = 'sandbox'
      WHERE l.token = $1`,
    [token]
  )
  const link = rows[0] as TrialRow | undefined
  if (!link) {
    trialError(res, 404, 'TRIAL_NOT_FOUND', 'trial link does not exist')
    return
  }
  if (link.revoked_at) {
    trialError(res, 410, 'TRIAL_REVOKED', 'trial link has been revoked')
    return
  }
  if (expired(link.expires_at)) {
    trialError(res, 410, 'TRIAL_EXPIRED', 'trial link has expired')
    return
  }
  if (link.superseded_by) {
    trialError(res, 410, 'TRIAL_PUBLISHED', 'sandbox agent has been published; trial link is closed', {
      publishedAgentId: link.superseded_by,
    })
    return
  }

  const method = String(req.body?.method ?? 'tools/list') as TrialMethod
  if (!TRIAL_METHODS.includes(method)) {
    trialError(res, 400, 'INVALID_METHOD', `method must be ${TRIAL_METHODS.join(' | ')}`)
    return
  }
  const tool = typeof req.body?.tool === 'string' ? req.body.tool.trim() : ''
  if (method === 'tools/call' && !tool) {
    trialError(res, 400, 'INVALID_TOOL', 'tools/call requires tool name')
    return
  }
  const rawArgs = req.body?.arguments
  if (rawArgs !== undefined && (rawArgs === null || typeof rawArgs !== 'object' || Array.isArray(rawArgs))) {
    trialError(res, 400, 'INVALID_ARGS', 'arguments must be an object')
    return
  }

  const endpoint = typeof link.sandbox_state?.endpoint === 'string' ? link.sandbox_state.endpoint : ''
  if (!endpoint) {
    trialError(res, 400, 'NO_ENDPOINT', 'sandbox agent has no endpoint')
    return
  }

  if (method === 'tools/call') {
    // 与自测同一把锁：先确认目标工具显式声明只读，再放行。
    const listed = await callSandboxMcp(
      endpoint,
      { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
      { maxBytes: MAX_TRIAL_RESPONSE_BYTES }
    )
    if (!listed.ok) {
      upstreamFail(res, listed)
      return
    }
    const tools = (listed.payload as any)?.result?.tools
    const target = Array.isArray(tools) ? tools.find((t: any) => t?.name === tool) : undefined
    if (!target) {
      trialError(res, 404, 'TOOL_NOT_FOUND', `tool "${tool}" is not exposed by this endpoint`)
      return
    }
    if (target?.annotations?.readOnlyHint !== true) {
      trialError(
        res,
        403,
        'SANDBOX_READ_ONLY',
        `Trial links only allow read-only tools: "${tool}" must declare annotations.readOnlyHint = true`
      )
      return
    }
  }

  // 先原子占一次额度，上游失败再退回：并发不会超发，失败不白扣。
  let usedCalls = Number(link.used_calls)
  let maxCalls = Number(link.max_calls)
  if (method === 'tools/call') {
    const reserved = await pool.query(
      `UPDATE sandbox_trial_links
          SET used_calls = used_calls + 1
        WHERE id = $1
          AND revoked_at IS NULL
          AND expires_at > NOW()
          AND used_calls < max_calls
        RETURNING used_calls, max_calls`,
      [link.id]
    )
    if (reserved.rows.length === 0) {
      // 并发下可能刚好被别的请求撤销 / 用尽 / 到期，回查一次给出准确错误。
      const { rows: currentRows } = await pool.query(
        `SELECT used_calls, max_calls, expires_at, revoked_at FROM sandbox_trial_links WHERE id = $1`,
        [link.id]
      )
      const current = currentRows[0] as
        | { used_calls: number; max_calls: number; expires_at: Date | string; revoked_at: Date | string | null }
        | undefined
      if (current?.revoked_at) {
        trialError(res, 410, 'TRIAL_REVOKED', 'trial link has been revoked')
        return
      }
      if (current && expired(current.expires_at)) {
        trialError(res, 410, 'TRIAL_EXPIRED', 'trial link has expired')
        return
      }
      trialError(res, 429, 'TRIAL_EXHAUSTED', 'trial link has no calls left', {
        maxCalls: Number(current?.max_calls ?? link.max_calls),
        usedCalls: Number(current?.used_calls ?? link.used_calls),
      })
      return
    }
    usedCalls = Number(reserved.rows[0].used_calls)
    maxCalls = Number(reserved.rows[0].max_calls)
  }

  const rpcId = Date.now()
  const rpcRequest =
    method === 'tools/call'
      ? { jsonrpc: '2.0', id: rpcId, method, params: { name: tool, arguments: rawArgs ?? {} } }
      : { jsonrpc: '2.0', id: rpcId, method, params: {} }

  const reply = await callSandboxMcp(endpoint, rpcRequest, { maxBytes: MAX_TRIAL_RESPONSE_BYTES })
  await recordSandboxRun({
    agentId: Number(link.agent_id),
    owner: link.owner,
    method,
    tool: method === 'tools/call' ? tool : undefined,
    ok: reply.ok,
    latencyMs: reply.latencyMs,
    errorCode: reply.errorCode,
    source: 'trial',
    request: method === 'tools/call' ? (rawArgs ?? {}) : undefined,
    response: reply.ok ? reply.payload : (reply.errorDetail ?? reply.errorCode),
  })

  if (!reply.ok) {
    if (method === 'tools/call') {
      await pool
        .query(
          `UPDATE sandbox_trial_links SET used_calls = GREATEST(used_calls - 1, 0) WHERE id = $1`,
          [link.id]
        )
        .catch((err: Error) => console.warn('[trial] failed to refund call:', err.message))
      usedCalls = Math.max(0, usedCalls - 1)
    }
    upstreamFail(res, reply)
    return
  }

  const payload = reply.payload
  const body: Record<string, unknown> =
    payload && typeof payload === 'object' && !Array.isArray(payload)
      ? { ...(payload as Record<string, unknown>) }
      : { jsonrpc: '2.0', result: payload ?? null }
  body.trial = {
    usedCalls,
    maxCalls,
    remaining: Math.max(0, maxCalls - usedCalls),
    expiresAt: isoString(link.expires_at),
  }
  res.json(body)
})

export default router
