// Actora Gateway — Chat Sessions & Tasks Route
// Parallel task management inside a dialog (proxied to Conversation Service):
//   POST   /api/v1/sessions                    — create a session
//   POST   /api/v1/sessions/:sessionId/tasks   — create a task (returns taskId immediately)
//   GET    /api/v1/sessions/:sessionId/tasks   — list tasks
//   GET    /api/v1/tasks/:taskId               — task detail
//   GET    /api/v1/tasks/:taskId/events        — SSE event stream
//   DELETE /api/v1/tasks/:taskId               — cancel task
//
// P4-2：导出 sessionsRouter / tasksRouter 两个显式子路由，供 actora-u2 在
//   /api/v1/sessions、/api/v1/tasks 全路径挂载（不再依赖根挂载 + 内部全路径）。
//   default export 保留原「根挂载」形态，仅用于 U0 过渡期与既有单测。

import { Router, type Request, type Response as ExpressResponse } from 'express'
import { getConversationProxy } from '../services/conversation-proxy'
import { resolveAccessSubject } from '../shared/access-subject'
import { resolveTenantKey } from '../services/tenant-keys'
import { pipeSSEWithUsage } from '../services/sse-usage'
import { agentAuthorizationPort, tokenBillingPort } from '../shared/contracts'
import { markTaskBilled } from '../platform/services/task-billing'
import { recordUsage } from '../services/usage'

const sessionsRouter = Router()
const tasksRouter = Router()

/**
 * P9 capability gate (2026-08-08): sessions / tasks are gated uniformly by
 * capability bits for ALL tenants — user JWT and B-end (partner) keys alike.
 * effective = tenant.allow_parallel_tasks ?? plan.features.parallel_tasks ?? true.
 * (Replaces the former R14 partner-only block: B-end keys now get the same
 * parallel-task surface as registered users, controlled by their plan.)
 */
function parallelTaskGate(req: Request, res: ExpressResponse, next: () => void): void {
  const planBit = req.tenant?.planFeatures?.parallel_tasks
  const effective = req.tenant?.allowParallelTasks ?? (typeof planBit === 'boolean' ? planBit : true)
  if (!effective) {
    res.status(403).json({
      error: 'Parallel tasks are disabled for this tenant',
      code: 'PARALLEL_TASKS_DISABLED',
    })
    return
  }
  next()
}

// P9 capability gate 对 sessions 与 tasks 两个子路由分别生效（与拆分前等价）。
sessionsRouter.use(parallelTaskGate)
tasksRouter.use(parallelTaskGate)

/**
 * Resolve stored BYOK (tenantKeyId) → plaintext key/endpoint/model.
 * Anonymous callers (no tenant on the request) fall through to the platform /
 * header key even if a stale tenantKeyId is present.
 */
async function resolveStoredKey(
  req: Request,
  tenantKeyId: string | undefined,
): Promise<{ key?: string; endpoint?: string; model?: string }> {
  if (!tenantKeyId || !req.tenant) return {}
  const tk = await resolveTenantKey(tenantKeyId, req.tenant.id)
  if (!tk) {
    const err = new Error('Tenant API key not found or inactive') as Error & { status?: number }
    err.status = 400
    throw err
  }
  return { key: tk.key, endpoint: tk.endpoint, model: tk.model ?? undefined }
}

/**
 * Pipe a task's SSE stream to the client, metering platform-LLM tokens exactly
 * once per task. The `done` event carries usage + llmSource from the
 * conversation service (exact billing source). Tasks that complete without any
 * subscriber are metered separately via the completion callback
 * (POST /api/v1/internal/task-billing) — both channels share the idempotent
 * billed-task set so tokens are never double-counted.
 */
async function pipeTaskSSE(
  upstream: globalThis.Response,
  res: ExpressResponse,
  taskId: string,
  tenantId?: string,
): Promise<void> {
  if (!upstream.ok) {
    res.status(upstream.status).json({ error: 'Conversation service error' })
    return
  }
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    'Connection': 'keep-alive',
    'X-Accel-Buffering': 'no',
  })
  // 自控 flushHeaders：首字节立即下发，避免反代/网关等待缓冲把 SSE 压成一次性响应。
  res.flushHeaders()

  let platformTokens = 0
  let promptTokens = 0
  let completionTokens = 0
  let toolCalls = 0
  let model: string | undefined
  let agentId: number | null = null
  await pipeSSEWithUsage(upstream, res, ({ totalTokens, promptTokens: pt, completionTokens: ct, llmSource, model: m, agentId: aid, toolCalls: tc }) => {
    if (llmSource === 'platform' && totalTokens > 0) {
      platformTokens += totalTokens
      promptTokens += pt
      completionTokens += ct
      toolCalls += tc ?? 0
      if (m) model = m
      if (aid !== undefined && aid !== null) agentId = aid
    }
  })

  if (platformTokens > 0 && tenantId && markTaskBilled(taskId)) {
    tokenBillingPort().billPlatformTokens(tenantId, platformTokens).catch(() => {})
    // Task-path usage detail (platform mode) — shared recordUsage mirrors
    // chat.ts so multi-task conversations show up in /tenant/usage.
    // Fire-and-forget: never blocks the (already-ended) SSE response.
    recordUsage({
      tenantId,
      keySource: 'platform',
      model: model || 'unknown',
      tokensPrompt: promptTokens,
      tokensCompletion: completionTokens,
      tokensTotal: platformTokens,
      toolCalls,
      agentId,
    })
  }
}

// POST /api/v1/sessions — create a session
sessionsRouter.post('/', async (req: Request, res: ExpressResponse) => {
  try {
    const { sessionId, agentId, title } = req.body || {}
    const endUserId = (req.headers['x-end-user-id'] as string | undefined) || req.body?.endUserId

    // Access boundary: sessions may only be created for agents the caller
    // owns or has an active subscription to. B-end (partner) callers may
    // proxy an end-user's subscription via X-End-User-Id (0x wallet).
    // 工单类路径不允许按次付费（allowPay=false）→ 未订阅直接 403。
    if (agentId !== undefined && agentId !== null && agentId !== '') {
      const subject = resolveAccessSubject(req.tenant?.walletAddress || 'unknown', req.tenant?.kind, endUserId)
      const auth = await agentAuthorizationPort().authorize(subject, Number(agentId), { allowPay: false })
      if (!auth.allowed) {
        return res.status(auth.status ?? 403).json({
          error: auth.reason ?? 'No subscription access to this agent',
          code: auth.code ?? 'AGENT_ACCESS_DENIED',
        })
      }
    }

    const upstream = await getConversationProxy().createSession({
      sessionId,
      agentId,
      endUserId,
      title,
      tenantAddress: req.tenant?.walletAddress || 'unknown',
    })
    const body = await upstream.json()
    return res.status(upstream.status).json(body)
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    return res.status((err as Error & { status?: number }).status ?? 500).json({ error: message })
  }
})

// POST /api/v1/sessions/:sessionId/tasks — create a task (executes in background)
sessionsRouter.post('/:sessionId/tasks', async (req: Request, res: ExpressResponse) => {
  try {
    const { sessionId } = req.params
    const { agentId, message, enableMemory, history, prompt, skills, tenantKeyId } = req.body || {}
    const endUserId = (req.headers['x-end-user-id'] as string | undefined) || req.body?.endUserId

    if (!message) return res.status(400).json({ error: 'message is required' })
    const hasAgentId = agentId !== undefined && agentId !== null && agentId !== ''
    const hasInline = typeof prompt === 'string' || (Array.isArray(skills) && skills.length > 0)
    if (!hasAgentId && !hasInline) {
      return res.status(400).json({ error: 'agentId or inline prompt/skills is required' })
    }

    // Access boundary: tasks may only run for agents the caller owns or is
    // subscribed to. Inline mode (no agentId) is unaffected. B-end (partner)
    // callers may proxy an end-user's subscription via X-End-User-Id (0x wallet).
    // 多链：判权返回所用链，随任务落库，取上下文时按同链精确命中。
    let chain: string | undefined
    if (hasAgentId) {
      const subject = resolveAccessSubject(req.tenant?.walletAddress || 'unknown', req.tenant?.kind, endUserId)
      const auth = await agentAuthorizationPort().authorize(subject, Number(agentId), { allowPay: false })
      chain = auth.chain
      if (!hasInline && !auth.allowed) {
        return res.status(auth.status ?? 403).json({
          error: auth.reason ?? 'No subscription access to this agent',
          code: auth.code ?? 'AGENT_ACCESS_DENIED',
        })
      }
    }

    // 中心化（自营）Agent 用负 ID，判权链固定回退 bsc（见 resolveAgentChains），
    // 但它的行在库里是 chain='central'；下传 bsc 会让 conversation-service 按 bsc 查库 404。
    const contextChain = hasAgentId && Number(agentId) < 0 ? 'central' : chain

    // P9 capability gate is enforced once at router.use(parallelTaskGate).

    // Platform-key mode: a partner task without BYOK uses the platform LLM key
    // and is metered against the tenant's plan quota — via SSE for streamed
    // tasks and via the completion callback for background tasks (exact token
    // counts from the done event's usage + llmSource).
    const { key: headerApiKey, endpoint, model } = await resolveStoredKey(req, tenantKeyId)
    // 平台 LLM 配额不在此处预检：resolver 在 conversation-service 侧确定
    // llmSource 后才回调 /internal/quota-check（它能看见 tenant_llm_configs
    // 持久 BYOK key），避免本层盲判误 429。
    const upstream = await getConversationProxy().createTask({
      sessionId,
      tenantAddress: req.tenant?.walletAddress || 'unknown',
      agentId: hasAgentId ? Number(agentId) : undefined,
      message: String(message),
      enableMemory: Boolean(enableMemory),
      history,
      endUserId,
      prompt: typeof prompt === 'string' ? prompt : undefined,
      skills,
      chain: contextChain,
      headerApiKey: headerApiKey || (req.headers['x-llm-api-key'] as string | undefined),
      headerEndpoint: endpoint || (req.headers['x-llm-endpoint'] as string | undefined),
      headerModel: model || (req.headers['x-llm-model'] as string | undefined),
    })
    const body = await upstream.json()
    return res.status(upstream.status).json(body)
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    return res.status((err as Error & { status?: number }).status ?? 500).json({ error: message })
  }
})

// GET /api/v1/sessions/:sessionId/tasks — list tasks
sessionsRouter.get('/:sessionId/tasks', async (req: Request, res: ExpressResponse) => {
  try {
    const upstream = await getConversationProxy().listTasks(req.params.sessionId)
    const body = await upstream.json()
    return res.status(upstream.status).json(body)
  } catch (err) {
    return res.status(500).json({ error: (err as Error).message })
  }
})

// GET /api/v1/tasks/:taskId — task detail
tasksRouter.get('/:taskId', async (req: Request, res: ExpressResponse) => {
  try {
    const upstream = await getConversationProxy().getTask(req.params.taskId)
    const body = await upstream.json()
    return res.status(upstream.status).json(body)
  } catch (err) {
    return res.status(500).json({ error: (err as Error).message })
  }
})

// GET /api/v1/tasks/:taskId/events — SSE stream (replay + live)
tasksRouter.get('/:taskId/events', async (req: Request, res: ExpressResponse) => {
  try {
    const upstream = await getConversationProxy().streamTaskEvents(req.params.taskId)
    await pipeTaskSSE(upstream, res, req.params.taskId, req.tenant?.id)
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    res.write(`data: ${JSON.stringify({ type: 'error', error: message })}\n\n`)
    res.end()
  }
})

// DELETE /api/v1/tasks/:taskId — cancel task
tasksRouter.delete('/:taskId', async (req: Request, res: ExpressResponse) => {
  try {
    const upstream = await getConversationProxy().cancelTask(req.params.taskId)
    const body = await upstream.json()
    return res.status(upstream.status).json(body)
  } catch (err) {
    return res.status(500).json({ error: (err as Error).message })
  }
})

// 过渡形态：U0 壳仍按根挂载使用（/api/v1/sessions...、/api/v1/tasks...）。
// actora-u2 组合根改用上方导出的 sessionsRouter / tasksRouter 显式全路径挂载。
const router = Router()
router.use('/sessions', sessionsRouter)
router.use('/tasks', tasksRouter)

export { sessionsRouter, tasksRouter }
export default router
