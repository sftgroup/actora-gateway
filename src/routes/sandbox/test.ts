import { Router, Request, Response } from 'express'
import { getPool } from '../../lib/db'
import { callSandboxMcp, probeSandboxMcp } from '../../services/sandbox-probe'
import { recordSandboxRun } from '../../services/sandbox-runs'
import { mergeSandboxAgentState } from '../../domains/identity-market/services/agent-store'
import {
  MAX_TEST_RESPONSE_BYTES,
  SANDBOX_TEST_RPM,
  TEST_METHODS,
  testRateLimited,
  type TestMethod,
} from './limits'
import { upstreamFail } from './upstream'

const router = Router()

router.post('/agents/:id/probe', async (req: Request, res: Response) => {
  const tenant = req.tenant
  if (!tenant) {
    res.status(401).json({ error: 'UNAUTHORIZED' })
    return
  }

  const id = Number(req.params.id)
  if (!Number.isInteger(id) || id >= 0) {
    res.status(400).json({ error: 'INVALID_ID', message: 'sandbox agent id must be a negative integer' })
    return
  }

  const pool = getPool()
  const { rows } = await pool.query(
    `SELECT id, owner, name, sandbox_state, superseded_by FROM agents
      WHERE chain = 'sandbox' AND id = $1 AND source = 'sandbox'`,
    [id]
  )
  const agent = rows[0]
  if (!agent) {
    res.status(404).json({ error: 'SANDBOX_AGENT_NOT_FOUND' })
    return
  }
  if (String(agent.owner).toLowerCase() !== tenant.walletAddress.toLowerCase()) {
    res.status(403).json({ error: 'NOT_OWNER', message: 'Only the owner can probe this sandbox agent' })
    return
  }
  if (agent.superseded_by) {
    res.status(409).json({ error: 'ALREADY_PUBLISHED', message: 'Sandbox agent has been published' })
    return
  }

  const endpoint = typeof agent.sandbox_state?.endpoint === 'string' ? agent.sandbox_state.endpoint : ''
  const probe = await probeSandboxMcp(endpoint)

  await mergeSandboxAgentState(id, { probe })

  res.status(200).json({ agent: { id: agent.id, name: agent.name, endpoint }, probe })
})

// ── 只读自测（M2）───────────────────────────────────────────────────────────
// 沙盒阶段只能验证「能不能被调用」，不能真的读写用户数据：
//   · 只允许 tools/list 与 tools/call；
//   · tools/call 必须命中声明的 readOnlyHint === true 的工具，否则 403；
//   · 独立限速（30 次/分钟/钱包），不消耗租户 LLM 配额；
//   · 每次出网都重做 SSRF 校验，响应体上限 128 KB。

// ── 自测留痕（M4）──────────────────────────────────────────────────────────
// 只记录真的发到上游的调用；本地校验失败（限速、归属、只读拦截）不记。
// 写入逻辑与试用链接共用 services/sandbox-runs.ts（source 区分 self / trial）。

router.post('/agents/:id/test', async (req: Request, res: Response) => {
  const tenant = req.tenant
  if (!tenant) {
    res.status(401).json({ error: 'UNAUTHORIZED' })
    return
  }

  const id = Number(req.params.id)
  if (!Number.isInteger(id) || id >= 0) {
    res.status(400).json({ error: 'INVALID_ID', message: 'sandbox agent id must be a negative integer' })
    return
  }

  const gate = testRateLimited(tenant.walletAddress)
  if (gate.limited) {
    res.setHeader('Retry-After', String(gate.retryAfter))
    res.status(429).json({
      error: 'RATE_LIMITED',
      message: `Sandbox self-test is limited to ${SANDBOX_TEST_RPM} calls per minute`,
      limit: SANDBOX_TEST_RPM,
      retryAfter: gate.retryAfter,
    })
    return
  }

  const { rows } = await getPool().query(
    `SELECT id, owner, name, sandbox_state, superseded_by FROM agents
      WHERE chain = 'sandbox' AND id = $1 AND source = 'sandbox'`,
    [id]
  )
  const agent = rows[0]
  if (!agent) {
    res.status(404).json({ error: 'SANDBOX_AGENT_NOT_FOUND' })
    return
  }
  if (String(agent.owner).toLowerCase() !== tenant.walletAddress.toLowerCase()) {
    res.status(403).json({ error: 'NOT_OWNER', message: 'Only the owner can test this sandbox agent' })
    return
  }
  if (agent.superseded_by) {
    res.status(409).json({ error: 'ALREADY_PUBLISHED', message: 'Sandbox agent has been published' })
    return
  }

  const method = String(req.body?.method ?? 'tools/list') as TestMethod
  if (!TEST_METHODS.includes(method)) {
    res.status(400).json({ error: 'INVALID_METHOD', message: `method must be ${TEST_METHODS.join(' | ')}` })
    return
  }
  const tool = typeof req.body?.tool === 'string' ? req.body.tool.trim() : ''
  if (method === 'tools/call' && !tool) {
    res.status(400).json({ error: 'INVALID_TOOL', message: 'tools/call requires tool name' })
    return
  }
  const rawArgs = req.body?.arguments
  if (rawArgs !== undefined && (rawArgs === null || typeof rawArgs !== 'object' || Array.isArray(rawArgs))) {
    res.status(400).json({ error: 'INVALID_ARGS', message: 'arguments must be an object' })
    return
  }

  const endpoint = typeof agent.sandbox_state?.endpoint === 'string' ? agent.sandbox_state.endpoint : ''
  if (!endpoint) {
    res.status(400).json({ error: 'NO_ENDPOINT', message: 'sandbox agent has no endpoint' })
    return
  }

  if (method === 'tools/call') {
    // 先拉工具清单，确认目标工具显式声明了只读；没有声明的一律不放行。
    const listed = await callSandboxMcp(
      endpoint,
      { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
      { maxBytes: MAX_TEST_RESPONSE_BYTES }
    )
    if (!listed.ok) {
      upstreamFail(res, listed)
      return
    }
    const tools = (listed.payload as any)?.result?.tools
    const target = Array.isArray(tools) ? tools.find((t: any) => t?.name === tool) : undefined
    if (!target) {
      res.status(404).json({ error: 'TOOL_NOT_FOUND', message: `tool "${tool}" is not exposed by this endpoint` })
      return
    }
    if (target?.annotations?.readOnlyHint !== true) {
      res.status(403).json({
        error: 'SANDBOX_READ_ONLY',
        message: `Sandbox self-test only allows read-only tools: "${tool}" must declare annotations.readOnlyHint = true`,
      })
      return
    }
  }

  const rpcId = Date.now()
  const rpcRequest =
    method === 'tools/call'
      ? { jsonrpc: '2.0', id: rpcId, method, params: { name: tool, arguments: rawArgs ?? {} } }
      : { jsonrpc: '2.0', id: rpcId, method, params: {} }

  const reply = await callSandboxMcp(endpoint, rpcRequest, { maxBytes: MAX_TEST_RESPONSE_BYTES })
  await recordSandboxRun({
    agentId: id,
    owner: agent.owner,
    method,
    tool: method === 'tools/call' ? tool : undefined,
    ok: reply.ok,
    latencyMs: reply.latencyMs,
    errorCode: reply.errorCode,
    request: method === 'tools/call' ? (rawArgs ?? {}) : undefined,
    response: reply.ok ? reply.payload : (reply.errorDetail ?? reply.errorCode),
  })
  if (!reply.ok) {
    upstreamFail(res, reply)
    return
  }

  const result = (reply.payload as any)?.result
  res.json({
    agentId: id,
    endpoint,
    method,
    latencyMs: reply.latencyMs,
    request: rpcRequest,
    response: { status: reply.status ?? 200, ok: true, body: reply.payload ?? null },
    ...(method === 'tools/list' && Array.isArray(result?.tools) ? { tools: result.tools } : {}),
    ...(method === 'tools/call' &&
    result?.content?.[0]?.type === 'text' &&
    typeof result.content[0].text === 'string'
      ? { text: result.content[0].text }
      : {}),
  })
})

export default router
