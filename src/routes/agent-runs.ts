// Actora Gateway — Agent Runs Route
// SSE proxy: forwards conversation requests to Conversation Service

import { Router, Request, Response } from 'express'
import { getConversationProxy } from '../services/conversation-proxy'
import { authorizeAgentCall } from '../services/agent-authorization'
import { resolveAgentAccess, resolveAccessSubject } from '../services/agent-access'
import type { ChainKey } from '../services/chain-config'
import { resolveTenantKey } from '../services/tenant-keys'
import { pipeSSEWithUsage } from '../services/sse-usage'
import { updateQuota } from '../middleware/rate-limiter'
import { recordUsage } from '../services/usage'
import { issueRunReceipt } from '../services/receipts'
import { consumeEntitlement } from '../services/entitlements'

const router = Router()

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

  // Access boundary: chat only with agents the caller owns or is subscribed to.
  // Pure-inline requests (no agentId) skip the boundary entirely. 未订阅的调用方
  // 走按次付费（402 + session key 凭证 + verify）—— 收款方是 agent 的
  // payout_address，未配置时回 409 而不是引导付款。判定逻辑收敛在
  // agent-authorization.ts（与 chat-tasks 共用）。B-end (partner) callers may
  // proxy an end-user's subscription via X-End-User-Id.
  const accessSubject = resolveAccessSubject(tenantAddress, req.tenant?.kind, endUserId)
  // 幂等键：同一次用户发送在「402 审批 → 重试」期间必须保持不变。否则
  // canAccessAgentOrPay 每次都生成随机 ref，spend_approvals 的 ref_id 随之变化，
  // 用户批准后重试也消费不到原审批，反而不断新建审批单。
  const rawIdem = req.headers['x-idempotency-key'] ?? req.body?.refId
  const idempotencyKey = typeof rawIdem === 'string' && rawIdem.trim()
    ? rawIdem.trim().slice(0, 128)
    : undefined
  // 多链：判权返回所用链，继续下传给 conversation-service，保证判权与取上下文同链
  // （同 ID 跨链冲突时不会取到别的链的同名 agent）。
  let chain: ChainKey | undefined
  if (hasAgentId && !hasInline && accessSubject && accessSubject !== 'unknown') {
    const auth = await authorizeAgentCall(accessSubject, Number(agentId), {
      allowPay: true,
      refId: idempotencyKey,
    })
    if (!auth.allowed) {
      return res.status(auth.status ?? 403).json({
        error: auth.reason ?? 'No subscription access to this agent',
        code: auth.code ?? 'AGENT_ACCESS_DENIED',
        ...(auth.payment ? { payment: auth.payment } : {}),
        ...(auth.approvalId ? { approvalId: auth.approvalId } : {}),
        ...(idempotencyKey ? { refId: idempotencyKey } : {}),
      })
    }
    chain = auth.chain
  } else if (hasAgentId) {
    chain = (await resolveAgentAccess(accessSubject, Number(agentId))).chain
  }

  // 中心化（自营）Agent 用负 ID，判权链固定回退 bsc（见 resolveAgentChains），
  // 但它的行在库里是 chain='central'；下传 bsc 会让 conversation-service 按 bsc 查库 404。
  const contextChain = hasAgentId && Number(agentId) < 0 ? 'central' : chain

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
      return res.status(upstream.status).json({ error: 'Conversation service error' })
    }

    // 078：次数配额（仅对设了 quota 的授权行生效；不限次 / 订阅 / owner 均无副作用）。
    // 放在上游确认可用之后、开始推流之前：一次成功进入运行 = 消耗 1 次。
    if (hasAgentId && chain) {
      void consumeEntitlement(accessSubject, Number(agentId), Number(agentId) < 0 ? 'central' : chain)
    }

    // Pipe SSE stream from Conversation Service to client.
    // Platform-mode runs (no BYOK headers / stored key) are metered against the
    // tenant's plan quota using the `done` event's usage + llmSource.
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no',
    })

    let platformTokens = 0
    let promptTokens = 0
    let completionTokens = 0
    let toolCalls = 0
    let model: string | undefined
    let usageAgentId: number | null = null
    await pipeSSEWithUsage(upstream, res, ({ totalTokens, promptTokens: pt, completionTokens: ct, llmSource, model: m, agentId: aid, toolCalls: tc }) => {
      // Only count when the run actually used the platform LLM key. Fall back to
      // the header heuristic for older conversation-service versions that don't
      // emit llmSource yet.
      const isPlatform = llmSource === 'platform' || (llmSource === undefined && !headerApiKey && !tenantKeyId)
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
      updateQuota(req.tenant.id, platformTokens).catch(() => {})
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

    // 065：调用回执（平台签名；rail 由 owner / entitlement / 订阅反查）。
    // 流已结束，签发失败不影响客户端；可经 GET /api/v1/receipts/:id 回查验签。
    if (hasAgentId && chain) {
      void issueRunReceipt({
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
    if (hasAgentId && chain) {
      void issueRunReceipt({
        chain,
        agentId: Number(agentId),
        subject: accessSubject,
        status: 'error',
        latencyMs: Date.now() - startedAt,
        meta: { phase: 'stream_failed' },
      })
    }
    res.write(`data: ${JSON.stringify({ type: 'error', error: message })}\n\n`)
    res.end()
  }
})

// GET /api/v1/agent/runs/:runId — session detail (placeholder)
router.get('/runs/:runId', (_req, res) => {
  res.json({ runId: _req.params.runId, status: 'ok', note: 'Phase 2: Observability' })
})

export default router
