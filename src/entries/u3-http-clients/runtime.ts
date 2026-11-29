// ---------------------------------------------------------------------------
// Actora U3 — G3 runtime 适配层
// ---------------------------------------------------------------------------
// · LLM 解析 / 日上限 / token 记账 / 用量写入 → G3 内部端点
// · 对话流式执行 → 直连 conversation-service（G3 进程），保持 `Response` 语义
// 失败语义与原实现对齐：LLM 解析 → none，日上限 → 放行(null)，owner-key →
// false / null（fail-closed），用量 → 告警 + 丢弃计数（不阻断已结束的响应）。
// ---------------------------------------------------------------------------

import { config } from '../../config'
import * as agentLlm from '../../services/agent-llm'
import * as agentOwnerLlm from '../../services/agent-owner-llm'
import * as conversationProxy from '../../services/conversation-proxy'
import * as tokenCredits from '../../services/token-credits'
import * as usage from '../../services/usage'
import { remoteCallsEnabled } from './config'
import { CONVERSATION_RUN_PATH } from './contracts'
import { postJson, postUpstreamStream } from './http'

export type { AgentLlmResolution, PlatformLlmContext } from '../../services/agent-llm'
export type { OwnerLlmKey } from '../../services/agent-owner-llm'
export type { RecordUsageParams } from '../../services/usage'

type LlmResolution = Awaited<ReturnType<typeof agentLlm.resolveAgentLlm>>
type DailyCap = Awaited<ReturnType<typeof agentLlm.checkAgentPlatformDailyCap>>
type OwnerKeyResult = Awaited<ReturnType<typeof agentOwnerLlm.resolveAgentOwnerLlmKey>>
type ConversationProxyInstance = ReturnType<typeof conversationProxy.getConversationProxy>
type StreamRunParams = Parameters<ConversationProxyInstance['streamRun']>[0]

/** 用量事件被丢弃的累计次数（进程级；供指标/巡检读取，P3 改事件队列）。 */
let usageDropCount = 0

export function getUsageDropCount(): number {
  return usageDropCount
}

export const resolveAgentLlm: typeof agentLlm.resolveAgentLlm = async (agentId, chain) => {
  if (!remoteCallsEnabled()) return agentLlm.resolveAgentLlm(agentId, chain)
  try {
    return await postJson<LlmResolution>('runtimeResolveLlm', { agentId, chain })
  } catch {
    return { mode: 'none', reason: 'no_tenant' }
  }
}

export const checkAgentPlatformDailyCap: typeof agentLlm.checkAgentPlatformDailyCap = async (
  agentId,
  limit,
) => {
  if (!remoteCallsEnabled()) return agentLlm.checkAgentPlatformDailyCap(agentId, limit)
  try {
    return await postJson<DailyCap>('runtimeDailyCap', { agentId, limit })
  } catch {
    // 与原实现一致：计数故障不阻断执行，平台配额处仍有兜底。
    return null
  }
}

/** 记账接口：第 3 个参数是执行 id（幂等键锚点），可省略，兼容本地 2 参调用。 */
type BillPlatformTokens = (
  tenantId: string,
  tokens: number,
  eventId?: string,
) => Promise<void>

/**
 * 平台 token 记账。
 *
 * 幂等键：`eventId` 语义固定为「执行 id」——即 conversation-service 为一次 run
 * 分配的 `runId`（见 agent-runner.ts 的 `done.runId`），不要传事件流里的其它 id。
 * 传入后键为 `bill:<runId>`（同一执行重复上报/重试均去重）；未传时由 postJson 在
 * 重试循环外生成一次性 UUID —— 同一次调用的 HTTP 重试复用同一个键，不会因重试
 * 重复扣费。不能用 payload 派生（同租户同 token 数的两次真实执行必须各记一次，
 * 不能被幂等吞掉）。
 */
export const billPlatformTokens: BillPlatformTokens = async (
  tenantId,
  tokens,
  eventId?: string,
) => {
  if (!remoteCallsEnabled()) return tokenCredits.billPlatformTokens(tenantId, tokens)
  await postJson<unknown>(
    'runtimeBillTokens',
    { tenantId, tokens },
    eventId ? { idempotencyKey: `bill:${eventId}` } : {},
  )
}

export const recordUsage: typeof usage.recordUsage = (p) => {
  if (!remoteCallsEnabled()) {
    usage.recordUsage(p)
    return
  }
  // fire-and-forget：计量失败不得阻断已结束的响应，但必须可观测（丢弃 = 收入漏损）。
  // 端点是 usage_logs 唯一写入口：调用方事件 id 作幂等键（重复上报不重复计数），
  // 缺省时 postJson 生成一次性键（跨重试稳定）。
  void postJson<unknown>(
    'runtimeUsage',
    p,
    p.idempotencyKey ? { idempotencyKey: p.idempotencyKey } : {},
  ).catch((err) => {
    usageDropCount += 1
    console.warn(
      `[u3] usage.record dropped count=${usageDropCount} tenant=${p.tenantId} ` +
        `agent=${p.agentId ?? '-'} keySource=${p.keySource} tokens=${p.tokensTotal ?? '-'}: ` +
        (err as Error).message,
    )
  })
}

export const hasDefaultLlmKey: typeof agentOwnerLlm.hasDefaultLlmKey = async (owner) => {
  if (!remoteCallsEnabled()) return agentOwnerLlm.hasDefaultLlmKey(owner)
  try {
    return await postJson<boolean>('runtimeOwnerKey', {
      fn: 'hasDefaultLlmKey',
      owner: owner ?? null,
    })
  } catch {
    // 与原实现一致：查询失败视为「无默认 BYOK」（fail-closed）。
    return false
  }
}

export const resolveAgentOwnerLlmKey: typeof agentOwnerLlm.resolveAgentOwnerLlmKey = async (
  agentId,
  chain,
) => {
  if (!remoteCallsEnabled()) return agentOwnerLlm.resolveAgentOwnerLlmKey(agentId, chain)
  try {
    return await postJson<OwnerKeyResult>('runtimeOwnerKey', {
      fn: 'resolveAgentOwnerLlmKey',
      agentId,
      chain,
    })
  } catch {
    // null = guest 不可执行（fail-closed），与本地实现一致。
    return null
  }
}

/** 远端对话代理：只实现 MCP 用到的 `streamRun`，其余方法不参与 U3 调用。 */
function buildRemoteConversationProxy(): ConversationProxyInstance {
  const serviceUrl = config.conversationServiceUrl.replace(/\/+$/, '')
  const proxy = {
    streamRun: async (params: StreamRunParams): Promise<Response> => {
      const headers: Record<string, string> = {
        'X-Tenant-Address': params.tenantAddress,
        'X-Internal-Token': config.conversationServiceToken,
      }
      if (params.endUserId) headers['X-End-User-Id'] = params.endUserId
      if (params.headerApiKey) headers['X-Llm-Api-Key'] = params.headerApiKey
      if (params.headerEndpoint) headers['X-Llm-Endpoint'] = params.headerEndpoint
      if (params.headerModel) headers['X-Llm-Model'] = params.headerModel
      return postUpstreamStream(`${serviceUrl}${CONVERSATION_RUN_PATH}`, {
        agentId: params.agentId,
        message: params.message,
        enableMemory: params.enableMemory,
        contextBudget: params.contextBudget,
        history: params.history,
        prompt: params.prompt,
        skills: params.skills,
        chain: params.chain,
      }, headers)
    },
  }
  return proxy as unknown as ConversationProxyInstance
}

let remoteConversationProxy: ConversationProxyInstance | null = null

export function getConversationProxy(): ConversationProxyInstance {
  if (!remoteCallsEnabled()) return conversationProxy.getConversationProxy()
  if (!remoteConversationProxy) remoteConversationProxy = buildRemoteConversationProxy()
  return remoteConversationProxy
}
