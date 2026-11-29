// ---------------------------------------------------------------------------
// Actora Gateway — actora_agent_call: guest (L0) branch
// ---------------------------------------------------------------------------

import { config } from '../../../../../../config'
import { resolveAgentLlm } from '../../../../../../entries/u3-http-clients/runtime'
import { collectGuestChat, collectPlatformChat, loopErrorText } from '../../chat'
import { GUEST_CHAT_RPM, guestRateLimited } from '../../guest-limit'
import { platformLlmGate } from '../../platform-llm'
import type { ToolCtx } from '../../types'
import { handleX402Call } from './x402'

export async function handleGuestCall(
  ctx: ToolCtx,
  params: {
    agentId: number
    input: string
    agentChain: string
    agentChainLabel: string
    free: boolean
  },
): Promise<unknown> {
  const { agentId, input, agentChain, agentChainLabel, free } = params
  // 执行凭证：开发者默认 BYOK 优先；未配置时若该 Agent 开启
  // use_platform_llm，则由平台 LLM 兜底（token 计入所有者租户）。
  // 闸门在免费执行与 x402 报价之前，避免用户付款后才发现无法执行。
  const llm = await resolveAgentLlm(agentId, agentChain)
  if (llm.mode === 'none') {
    return {
      error: 'developer_llm_key_required',
      identityLevel: 'L0',
      agentId,
      chain: agentChainLabel,
      message:
        "This agent's developer has not configured a default LLM key, so guest calls are unavailable. " +
        'The developer must add one in Settings, or sign in to call with your own account.',
      authorizeUrl: `${config.oauthIssuer}/marketplace/agent/${agentId}`,
      // 给调用方一个可转交给 Agent 作者的操作入口（开发者需在此设为默认）。
      developerActionUrl: `${config.oauthIssuer}/user/settings`,
    }
  }
  const runGuest = (): Promise<unknown> =>
    llm.mode === 'byok'
      ? collectGuestChat(agentId, input, agentChain, llm.key)
      : collectPlatformChat(agentId, input, agentChain, llm)

  if (free) {
    const limit = guestRateLimited(ctx.clientIp)
    if (limit.limited) {
      return {
        error: 'rate_limited',
        identityLevel: 'L0',
        message: `Guest calls are limited to ${GUEST_CHAT_RPM}/minute. Retry after ${limit.retryAfter}s.`,
        retryAfter: limit.retryAfter,
      }
    }
    if (llm.mode === 'platform') {
      const gateErr = await platformLlmGate(agentId, agentChainLabel, llm, 'L0')
      if (gateErr) return gateErr
    }
    const reply = await runGuest()
    // 旧版上游把循环异常当正文返回时，这里恢复成失败语义（MCP isError）。
    if (loopErrorText(reply) && !(reply && typeof reply === 'object' && 'error' in reply)) {
      return {
        error: loopErrorText(reply),
        agentId,
        chain: agentChainLabel,
        payment: 'free',
        identityLevel: 'L0',
      }
    }
    return {
      agentId,
      chain: agentChainLabel,
      payment: 'free',
      identityLevel: 'L0',
      ...(reply as Record<string, unknown>),
    }
  }

  // 平台兜底：先查所有者 token 额度 / Agent 日上限，再决定是否下发 402。
  if (llm.mode === 'platform') {
    const gateErr = await platformLlmGate(agentId, agentChainLabel, llm, 'L0')
    if (gateErr) return gateErr
  }

  return handleX402Call(ctx, { agentId, input, agentChain, agentChainLabel, runGuest })
}
