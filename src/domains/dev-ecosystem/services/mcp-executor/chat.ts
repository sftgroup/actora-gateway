// ---------------------------------------------------------------------------
// Actora Gateway — MCP executor chat collection
// ---------------------------------------------------------------------------
// Conversation SSE parsing and the three execution paths used by
// actora_agent_call: registered-user chat, guest / API-key owner BYOK chat,
// and platform LLM fallback (billed to the agent owner's tenant).
// ---------------------------------------------------------------------------

import type { OwnerLlmKey } from '../../../../entries/u3-http-clients/runtime'
import type { PlatformLlmContext } from '../../../../entries/u3-http-clients/runtime'
import { getConversationProxy } from '../../../../entries/u3-http-clients/runtime'
import { billPlatformTokens } from '../../../../entries/u3-http-clients/runtime'
import { recordUsage } from '../../../../entries/u3-http-clients/runtime'
import { gatewayApiBase } from './gateway-client'

/** `done` 事件里的用量元数据（平台 LLM 兜底计量用）。 */
export interface ChatStreamMeta {
  usage?: { promptTokens?: number; completionTokens?: number; totalTokens?: number }
  llmSource?: string
  model?: string
  toolCalls?: number
  /** conversation-service 为本次执行分配的稳定 id（记账/用量的幂等键锚点）。 */
  runId?: string
}

/** SSE 文本 → { 载荷, 用量元数据 }；上游 error 事件直接转成 error。 */
export function parseChatStreamDetailed(text: string): { payload: unknown; meta: ChatStreamMeta } {
  let reply = ''
  let meta: ChatStreamMeta = {}
  const toolCalls: { name: string; arguments: Record<string, unknown> }[] = []
  for (const line of text.split('\n')) {
    if (!line.startsWith('data: ')) continue
    try {
      const ev = JSON.parse(line.slice(6)) as Record<string, any>
      if (ev.type === 'text') reply += ev.content ?? ''
      else if (ev.type === 'tool_call') toolCalls.push({ name: ev.toolName ?? '', arguments: ev.toolArgs ?? {} })
      else if (ev.type === 'done') {
        meta = {
          usage: ev.usage ?? undefined,
          llmSource: typeof ev.llmSource === 'string' ? ev.llmSource : undefined,
          model: typeof ev.model === 'string' ? ev.model : undefined,
          toolCalls: typeof ev.toolCalls === 'number' ? ev.toolCalls : undefined,
          runId: typeof ev.runId === 'string' ? ev.runId : undefined,
        }
      } else if (ev.type === 'error') return { payload: { error: ev.error || 'Conversation error' }, meta }
    } catch { /* ignore malformed SSE lines */ }
  }
  return { payload: { reply, tool_calls: toolCalls }, meta }
}

export function parseChatStream(text: string): unknown {
  return parseChatStreamDetailed(text).payload
}

/**
 * 判断一次执行的返回是否代表失败，返回错误文案；成功返回 null。
 * 正常路径：上游 conversation-service 发 SSE error 事件 → parseChatStream 转成 {error}。
 * 兜底路径：旧版上游会把 SDK 的循环异常吞成正文 "Agent loop error: …"，
 * 若只认顶层 error 字段，付费回执会被误记为 status='ok'（声誉口径失真）。
 */
export function loopErrorText(reply: unknown): string | null {
  if (!reply || typeof reply !== 'object') return null
  const rec = reply as Record<string, unknown>
  if ('error' in rec) return typeof rec.error === 'string' ? rec.error : 'error'
  const text = typeof rec.reply === 'string' ? rec.reply.trimStart() : ''
  return text.startsWith('Agent loop error:') ? text : null
}

/** Run a single-turn conversation (POST /agent/runs) and collect the SSE stream. */
export async function collectChat(auth: Record<string, string>, body: Record<string, unknown>): Promise<unknown> {
  const res = await fetch(`${gatewayApiBase}/agent/runs`, {
    method: 'POST',
    headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  if (!res.ok) {
    let detail = ''
    try { detail = await res.text() } catch {}
    return { error: `HTTP ${res.status}`, detail: detail.slice(0, 2000) }
  }
  return parseChatStream(await res.text())
}

/**
 * 游客 / API Key 调用（无调用方平台套餐）执行：直接用 Agent 开发者的默认
 * BYOK Key，不占租户配额。Owner 未配置默认 Key 时由 P6 平台兜底接管。
 */
export async function collectGuestChat(
  agentId: number,
  message: string,
  chain: string,
  ownerKey: OwnerLlmKey,
  tenantAddress: string = 'guest',
): Promise<unknown> {
  const upstream = await getConversationProxy().streamRun({
    agentId,
    message,
    tenantAddress,
    chain: agentId < 0 ? 'central' : chain,
    headerApiKey: ownerKey.apiKey,
    headerEndpoint: ownerKey.endpoint,
    headerModel: ownerKey.model ?? undefined,
  })
  if (!upstream.ok) return { error: `HTTP ${upstream.status}` }
  return parseChatStream(await upstream.text())
}

/** 平台记账缺少 runId 的次数（进程级；供指标/巡检抓取，P3 对账聚类用）。 */
let billingWithoutRunIdCount = 0

export function getBillingWithoutRunIdCount(): number {
  return billingWithoutRunIdCount
}

/**
 * P6 平台 LLM 兜底执行：不带 X-Llm-Api-Key，conversation service 用自身平台
 * Key，并以 Agent 所有者钱包做额度回调校验。结束后把 token 计入所有者租户
 * （usage_logs.key_source='platform_agent'）。
 */
export async function collectPlatformChat(
  agentId: number,
  message: string,
  chain: string,
  ctx: PlatformLlmContext,
): Promise<unknown> {
  const upstream = await getConversationProxy().streamRun({
    agentId,
    message,
    tenantAddress: ctx.ownerWallet,
    chain: agentId < 0 ? 'central' : chain,
    headerModel: ctx.model ?? undefined,
  })
  if (!upstream.ok) return { error: `HTTP ${upstream.status}` }
  const { payload, meta } = parseChatStreamDetailed(await upstream.text())

  // Owner 在 conversation-service 侧若另有持久 key，本次会判定 byok，不计平台额度。
  if (meta.llmSource !== 'platform') return payload

  const total = Number(meta.usage?.totalTokens ?? 0)
  if (Number.isFinite(total) && total > 0) {
    // 记账幂等键锚点 = 本次执行的 runId（conversation-service 分配）。
    // 该值即 runtime.billPlatformTokens 的 eventId 参数：eventId / executionId 同义 = runId。
    // 同一执行的重复上报 / HTTP 重试复用同一键；缺失时不阻断调用，但必须可观测。
    const executionId = meta.runId
    if (!executionId) {
      billingWithoutRunIdCount += 1
      console.warn(
        `[mcp-executor] code=billing_without_runId count=${billingWithoutRunIdCount} ` +
          `agent=${agentId} tenant=${ctx.ownerTenantId} — falling back to one-shot key; ` +
          'see P3 reconciliation backlog',
      )
    }
    try {
      await billPlatformTokens(ctx.ownerTenantId, total, executionId)
    } catch { /* 计量失败不影响已完成的调用 */ }
    recordUsage({
      tenantId: ctx.ownerTenantId,
      keySource: 'platform_agent',
      model: meta.model,
      tokensPrompt: Number(meta.usage?.promptTokens ?? 0),
      tokensCompletion: Number(meta.usage?.completionTokens ?? 0),
      tokensTotal: total,
      toolCalls: Number(meta.toolCalls ?? 0),
      agentId,
      // 与计费键区分命名空间：账单 bill:<runId>，用量 usage:<runId>。
      ...(executionId ? { idempotencyKey: `usage:${executionId}` } : {}),
    })
  }
  return payload
}
