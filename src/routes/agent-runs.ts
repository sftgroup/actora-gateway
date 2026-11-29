// Actora Gateway — Agent Runs Route
// SSE proxy: forwards conversation requests to Conversation Service
//
//   POST /runs        一次对话调用（SSE）；通过判权后落 agent_runs（096）
//   GET  /runs/:runId  调用流水详情（仅本人 / 本租户可读）

import { Router, Request, Response } from 'express'
import { getConversationProxy } from '../services/conversation-proxy'
import { startRun, finishRun, getRun } from '../services/agent-runs'
import { resolveAccessSubject } from '../shared/access-subject'
import { resolveTenantKey } from '../services/tenant-keys'
import { pipeSSEWithUsage } from '../services/sse-usage'
import { agentAccessPort, agentAuthorizationPort, entitlementPort, receiptsPort, tokenBillingPort } from '../shared/contracts'
import { recordUsage } from '../services/usage'

const router = Router()

/** 限额扣减是钱路径：超时按失败处理（fail-closed），不无限等待。 */
const ENTITLEMENT_CONSUME_TIMEOUT_MS = 5000

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs}ms`)), timeoutMs)
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (err) => {
        clearTimeout(timer)
        reject(err)
      },
    )
  })
}

// POST /api/v1/agent/runs — SSE streaming agent conversation
// x402 pay-per-request applies ONLY to conversations targeting an UNSUBSCRIBED
// agent (hasAgentId && !hasInline && no subscription). Pure-inline requests and
// subscribed/owned-agent conversations are never charged — the gate is applied
// in the handler after the access check, not as a blanket middleware.
router.post('/runs', async (req: Request, res: Response) => {
  const startedAt = Date.now()
  const { agentId, message, enableMemory, contextBudget, history, prompt, skills, tenantKeyId } = req.body
  const tenantAddress = req.tenant?.walletAddress || 'unknown'
  const endUserId = req.headers['x-end-user-id'] as string || undefined
  let headerApiKey = req.headers['x-llm-api-key'] as string | undefined
  let llmEndpoint = req.headers['x-llm-endpoint'] as string | undefined
  let llmModel = req.headers['x-llm-model'] as string | undefined

  if (!message) {
    return res.status(400).json({ error: 'message is required' })
  }
  const hasAgentId = agentId !== undefined && agentId !== null && agentId !== ''
  const hasInline = typeof prompt === 'string' || (Array.isArray(skills) && skills.length > 0)
  if (!hasAgentId && !hasInline) {
    return res.status(400).json({ error: 'agentId or inline prompt/skills is required' })
  }

  // BYOK via stored tenant key: resolve the tenant's own key server-side so the
  // plaintext key never leaves the gateway. Takes precedence over X-Llm-* headers.
  if (tenantKeyId) {
    const tk = await resolveTenantKey(tenantKeyId, req.tenant?.id)
    if (!tk) {
      return res.status(400).json({ error: 'Tenant API key not found or inactive' })
    }
    headerApiKey = tk.key
    llmEndpoint = tk.endpoint
    llmModel = tk.model ?? undefined
  }

  // 平台 LLM 配额不在此处预检：BYOK 有三条来源（请求头、gateway 存储的
  // tenantKeyId、conversation-service 的 tenant_llm_configs 持久 key），
  // 只有 conversation-service 的 resolver 能看到全部。它在确定 llmSource
  // 后回调 /internal/quota-check，避免本层盲判导致 BYOK 请求被误 429。

  // Access boundary: chat only with agents the caller owns or is subscribed to.
  // Pure-inline requests (no agentId) skip the boundary entirely. 未订阅的调用方
  // 收到 402 直付载荷（USDC 打到 agent 的 payout_address；不代扣、不挂起），
  // 未配置收款地址时回 409 而不是引导付款。判定逻辑收敛在
  // agent-authorization.ts（与 chat-tasks 共用）。B-end (partner) callers may
  // proxy an end-user's subscription via X-End-User-Id.
  const accessSubject = resolveAccessSubject(tenantAddress, req.tenant?.kind, endUserId)
  // 幂等键：透传给判权层并在 402 响应中回显，便于调用方关联同一次请求
  // （同一次用户发送在「402 → 付款 → 重试」期间保持不变）。
  const rawIdem = req.headers['x-idempotency-key'] ?? req.body?.refId
  const idempotencyKey = typeof rawIdem === 'string' && rawIdem.trim()
    ? rawIdem.trim().slice(0, 128)
    : undefined
  // 多链：判权返回所用链，继续下传给 conversation-service，保证判权与取上下文同链
  // （同 ID 跨链冲突时不会取到别的链的同名 agent）。
  // 平台自营 Agent（负 ID）纳入平台月套餐：付费套餐租户直接放行，
  // 用量由套餐 token 配额计量（sse-usage），不再逐 Agent 判订阅。
  const centralByPlan =
    hasAgentId &&
    Number(agentId) < 0 &&
    Boolean(req.tenant?.planId) &&
    (req.tenant?.planSlug ?? 'free') !== 'free'
  let chain: string | undefined
  if (centralByPlan) {
    chain = undefined
  } else if (hasAgentId && !hasInline && accessSubject && accessSubject !== 'unknown') {
    const auth = await agentAuthorizationPort().authorize(accessSubject, Number(agentId), { allowPay: true, refId: idempotencyKey })
    if (!auth.allowed) {
      return res.status(auth.status ?? 403).json({
        error: auth.reason ?? 'No subscription access to this agent',
        code: auth.code ?? 'AGENT_ACCESS_DENIED',
        ...(auth.payment ? { payment: auth.payment } : {}),
        ...(idempotencyKey ? { refId: idempotencyKey } : {}),
      })
    }
    chain = auth.chain
  } else if (hasAgentId) {
    chain = (await agentAccessPort().resolve(accessSubject, Number(agentId))).chain
  }

  // 中心化（自营）Agent 用负 ID，判权链固定回退 bsc（见 resolveAgentChains），
  // 但它的行在库里是 chain='central'；下传 bsc 会让 conversation-service 按 bsc 查库 404。
  const contextChain = hasAgentId && Number(agentId) < 0 ? 'central' : chain

  // 调用流水：判权通过后立刻落一条 running 行（096），runId 通过响应头回给调用方，
  // 便于把客户端日志与这张表对上。落库失败不影响对话。
  const runId = await startRun({
    tenantId: req.tenant?.id ?? null,
    tenantAddress: req.tenant?.walletAddress ?? '',
    subject: accessSubject && accessSubject !== 'unknown' ? accessSubject : '',
    endUserId: endUserId ?? null,
    chain: contextChain ?? '',
    agentId: hasAgentId ? Number(agentId) : null,
    idempotencyKey,
    messageChars: String(message).length,
  })
  res.setHeader('X-Run-Id', runId)

  try {
    const proxy = getConversationProxy()
    const upstream = await proxy.streamRun({
      agentId: hasAgentId ? Number(agentId) : undefined,
      message: String(message),
      tenantAddress,
      enableMemory: Boolean(enableMemory),
      contextBudget: contextBudget ? Number(contextBudget) : undefined,
      history,
      endUserId,
      headerApiKey,
      headerEndpoint: llmEndpoint,
      headerModel: llmModel,
      prompt: typeof prompt === 'string' ? prompt : undefined,
      skills,
      chain: contextChain,
    })
    if (!upstream.ok) {
      // Pass the upstream body through: quota rejections (429) carry the
      // limit_type / limit / used fields clients rely on.
      const body = await upstream.json().catch(() => ({ error: 'Conversation service error' }))
      await finishRun(runId, {
        status: 'error',
        error: String((body as Record<string, unknown>)?.error ?? `upstream ${upstream.status}`),
        latencyMs: Date.now() - startedAt,
        meta: { phase: 'upstream_rejected', upstreamStatus: upstream.status },
      })
      return res.status(upstream.status).json(body)
    }

    // 078：次数配额（仅对设了 quota 的授权行生效；不限次 / 订阅 / owner 均无副作用）。
    // 放在上游确认可用之后、开始推流之前：一次成功进入运行 = 消耗 1 次。
    // P6-2 G-7（C8）：改为 await + 超时 + fail-closed，幂等键 = runId（同一次 run
    // 重投只扣一次）；扣减失败不推流，避免「已消费但 200」或「推流后双扣」。
    if (hasAgentId && chain) {
      const consumeChain = Number(agentId) < 0 ? 'central' : chain
      try {
        await withTimeout(
          entitlementPort().consume(accessSubject, Number(agentId), consumeChain, runId),
          ENTITLEMENT_CONSUME_TIMEOUT_MS,
          'entitlement.consume',
        )
      } catch (err) {
        await finishRun(runId, {
          status: 'error',
          error: `entitlement consume failed: ${(err as Error)?.message ?? String(err)}`,
          latencyMs: Date.now() - startedAt,
          meta: { phase: 'entitlement_consume' },
        })
        return res.status(503).json({
          error: 'entitlement consume unavailable; retry later',
          code: 'DEPENDENCY_UNAVAILABLE',
        })
      }
    }

    // Pipe SSE stream from Conversation Service to client.
    // Platform-mode runs (no BYOK headers / stored key) are metered against the
    // tenant's plan quota using the `done` event's usage + llmSource.
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no',
    })
    // 自控 flushHeaders：首字节立即下发，SSE 不被反代缓冲整段截留。
    res.flushHeaders()

    let platformTokens = 0
    let promptTokens = 0
    let completionTokens = 0
    let toolCalls = 0
    let model: string | undefined
    let usageAgentId: number | null = null
    // 调用流水口径：无论平台 key 还是 BYOK，都记录本次 run 的用量与来源
    // （usage_logs 只记平台计费部分，两者用途不同）。
    let runTotalTokens = 0
    let runPromptTokens = 0
    let runCompletionTokens = 0
    let runToolCalls = 0
    let runModel: string | undefined
    let runLlmSource: 'platform' | 'byok' | '' = ''
    const pipeResult = await pipeSSEWithUsage(upstream, res, ({ totalTokens, promptTokens: pt, completionTokens: ct, llmSource, model: m, agentId: aid, toolCalls: tc }) => {
      // Only count when the run actually used the platform LLM key. Fall back to
      // the header heuristic for older conversation-service versions that don't
      // emit llmSource yet.
      const isPlatform = llmSource === 'platform' || (llmSource === undefined && !headerApiKey && !tenantKeyId)
      runTotalTokens += totalTokens
      runPromptTokens += pt
      runCompletionTokens += ct
      runToolCalls += tc ?? 0
      runLlmSource = llmSource ?? (headerApiKey || tenantKeyId ? 'byok' : 'platform')
      if (m) runModel = m
      if (isPlatform && totalTokens > 0) {
        platformTokens += totalTokens
        promptTokens += pt
        completionTokens += ct
        toolCalls += tc ?? 0
        if (m) model = m
        if (aid !== undefined && aid !== null) usageAgentId = aid
      }
    })
    // Meter after the stream closes — fire-and-forget, never blocks the response.
    if (platformTokens > 0 && req.tenant) {
      tokenBillingPort().billPlatformTokens(req.tenant.id, platformTokens).catch(() => {})
      // Single-turn path usage detail (platform mode) — shared recordUsage
      // mirrors chat.ts so the /agent/runs fallback also shows up in
      // /tenant/usage. Fire-and-forget.
      recordUsage({
        tenantId: req.tenant.id,
        keySource: 'platform',
        model: model || 'unknown',
        tokensPrompt: promptTokens,
        tokensCompletion: completionTokens,
        tokensTotal: platformTokens,
        toolCalls,
        agentId: usageAgentId,
      })
    }

    // 上游在流内报了 error（如 LLM 认证失败）：HTTP 仍是 200，但这次运行失败，
    // 流水与回执都必须记 error，不能沿用成功口径。
    if (pipeResult.error) {
      await finishRun(runId, {
        status: 'error',
        error: pipeResult.error,
        llmSource: runLlmSource,
        model: runModel ?? null,
        promptTokens: runPromptTokens,
        completionTokens: runCompletionTokens,
        totalTokens: runTotalTokens,
        toolCalls: runToolCalls,
        latencyMs: Date.now() - startedAt,
        meta: { phase: 'upstream_error' },
      })
      if (hasAgentId && chain) {
        void receiptsPort().issueRunReceipt({
          chain,
          agentId: Number(agentId),
          subject: accessSubject,
          status: 'error',
          latencyMs: Date.now() - startedAt,
          meta: { phase: 'upstream_error' },
        })
      }
      return
    }

    // 调用流水终态：ok + 本次 run 的用量/模型/端到端延迟（BYOK 也记）。
    await finishRun(runId, {
      status: 'ok',
      llmSource: runLlmSource,
      model: runModel ?? null,
      promptTokens: runPromptTokens,
      completionTokens: runCompletionTokens,
      totalTokens: runTotalTokens,
      toolCalls: runToolCalls,
      latencyMs: Date.now() - startedAt,
    })

    // 065：调用回执（平台签名；rail 由 owner / entitlement / 订阅反查）。
    // 流已结束，签发失败不影响客户端；可经 GET /api/v1/receipts/:id 回查验签。
    if (hasAgentId && chain) {
      void receiptsPort().issueRunReceipt({
        chain,
        agentId: Number(agentId),
        subject: accessSubject,
        latencyMs: Date.now() - startedAt,
        meta: {
          model: model ?? null,
          tokens: platformTokens,
          promptTokens,
          completionTokens,
          toolCalls,
          llmSource: headerApiKey || tenantKeyId ? 'byok' : 'platform',
        },
      })
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    await finishRun(runId, {
      status: 'error',
      error: message,
      latencyMs: Date.now() - startedAt,
      meta: { phase: 'stream_failed' },
    })
    if (hasAgentId && chain) {
      void receiptsPort().issueRunReceipt({
        chain,
        agentId: Number(agentId),
        subject: accessSubject,
        status: 'error',
        latencyMs: Date.now() - startedAt,
        meta: { phase: 'stream_failed' },
      })
    }
    // pipeSSEWithUsage 在 finally 里已结束响应；流已关闭时不能再写 SSE 帧，
    // 否则触发 ERR_STREAM_WRITE_AFTER_END（流水与回执已在上面记好）。
    if (!res.writableEnded) {
      res.write(`data: ${JSON.stringify({ type: 'error', error: message })}\n\n`)
      res.end()
    }
  }
})

// GET /api/v1/agent/runs/:runId — 单次调用流水（本人或本租户可读）
// 归属判定失败一律回 404（不暴露「这个 runId 存在但不属于你」）。
router.get('/runs/:runId', async (req: Request, res: Response) => {
  try {
    const run = await getRun(String(req.params.runId))
    const wallet = (req.tenant?.walletAddress || '').toLowerCase()
    const ownTenant = Boolean(run?.tenantId && req.tenant?.id && run.tenantId === req.tenant.id)
    const ownSubject = Boolean(run?.subject && wallet && run.subject.toLowerCase() === wallet)
    if (!run || (!ownTenant && !ownSubject)) {
      return res.status(404).json({ error: 'Run not found' })
    }
    res.json({ run })
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    res.status(500).json({ error: message })
  }
})

export default router
