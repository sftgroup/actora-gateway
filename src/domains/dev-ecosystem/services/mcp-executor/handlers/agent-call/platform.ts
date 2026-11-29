// ---------------------------------------------------------------------------
// Actora Gateway — actora_agent_call: platform agents (negative ID) and
// wallet-less API-key tenants.
// ---------------------------------------------------------------------------

import jwt from 'jsonwebtoken'
import { config } from '../../../../../../config'
import { hasSubscriptionAccess } from '../../../../../../entries/u3-http-clients/payments'
import { resolveAgentLlm } from '../../../../../../entries/u3-http-clients/runtime'
import { collectChat, collectGuestChat, collectPlatformChat } from '../../chat'
import { platformLlmGate } from '../../platform-llm'
import type { ApiKeyTenant, ToolCtx } from '../../types'

/**
 * 平台自营 Agent（central / 负 ID）：纳入平台月套餐。
 * 普通 MCP 客户端（Claude Desktop 等）不理解 402：引导它到支付页
 * 购买平台套餐 → 领取 API Key → 携 X-Api-Key 重试。
 */
export async function handlePlatformAgentCall(
  ctx: ToolCtx,
  agentId: number,
  input: string,
  token: string,
): Promise<unknown> {
  const paymentPageUrl = `${config.oauthIssuer}/pay/mcp?agent=${agentId}`
  if (token) {
    const reply = await collectChat({ Authorization: `Bearer ${token}` }, { message: input, agentId })
    return {
      agentId,
      chain: 'central',
      payment: 'plan',
      identityLevel: 'jwt',
      ...(reply as Record<string, unknown>),
    }
  }
  const caller = ctx.apiKeyTenant
  if (!caller) {
    return {
      error: 'platform_plan_required',
      identityLevel: 'L0',
      agentId,
      chain: 'central',
      message:
        'Platform agents are included in an Actora monthly plan. Buy a plan to get an API key, then retry with X-Api-Key.',
      paymentPageUrl,
    }
  }
  if (!caller.planId || caller.planSlug === 'free') {
    return {
      error: 'platform_plan_required',
      identityLevel: 'api_key',
      agentId,
      chain: 'central',
      message: 'Your API key is on the Free plan. Upgrade to a paid plan to call platform agents.',
      paymentPageUrl,
      currentPlan: caller.planSlug || 'free',
    }
  }
  const sessionToken = jwt.sign(
    { tenantId: caller.id, walletAddress: caller.walletAddress },
    config.jwtSecret,
    { expiresIn: config.sessionTtlSec }
  )
  const reply = await collectChat(
    { Authorization: `Bearer ${sessionToken}` },
    { message: input, agentId }
  )
  return {
    agentId,
    chain: 'central',
    payment: 'plan',
    identityLevel: 'api_key',
    ...(reply as Record<string, unknown>),
  }
}

/**
 * 无钱包订阅者（X-Api-Key）：按订阅判权；LLM 优先用其平台套餐，
 * 无套餐时用 Agent 开发者默认 BYOK，未配置则由 P6 平台兜底（计入 owner）。
 */
export async function handleApiKeyCall(
  ctx: ToolCtx,
  params: {
    agentId: number
    input: string
    agentChain: string
    agentChainLabel: string
    free: boolean
    caller: ApiKeyTenant
  },
): Promise<unknown> {
  const { agentId, input, agentChain, agentChainLabel, free, caller } = params
  const hasPlatformPlan = Boolean(caller.planId)
  // 有平台套餐时走套餐 Key，不必读开发者 BYOK（省一次查库）。
  const llm = hasPlatformPlan ? null : await resolveAgentLlm(agentId, agentChain)
  const keyRequired = {
    error: 'developer_llm_key_required',
    identityLevel: 'api_key',
    agentId,
    chain: agentChainLabel,
    message:
      "This agent's developer has not configured a default LLM key, and your account has no platform plan. " +
      'Ask the developer to add one, or purchase a platform plan.',
    authorizeUrl: `${config.oauthIssuer}/marketplace/agent/${agentId}`,
    developerActionUrl: `${config.oauthIssuer}/user/settings`,
  }
  if (llm?.mode === 'none') return keyRequired

  const allowed = free || (await hasSubscriptionAccess(caller.walletAddress, agentId, ctx.ck))
  if (!allowed) {
    return {
      error: 'subscription_required',
      identityLevel: 'api_key',
      agentId,
      chain: agentChainLabel,
      message:
        'This agent requires an active subscription. Subscribe with the same email, then retry.',
      authorizeUrl: `${config.oauthIssuer}/marketplace/agent/${agentId}`,
    }
  }

  let reply: unknown
  if (hasPlatformPlan) {
    const sessionToken = jwt.sign(
      { tenantId: caller.id, walletAddress: caller.walletAddress },
      config.jwtSecret,
      { expiresIn: config.sessionTtlSec }
    )
    reply = await collectChat(
      { Authorization: `Bearer ${sessionToken}` },
      { message: input, agentId }
    )
  } else if (!llm) {
    return keyRequired
  } else {
    if (llm.mode === 'platform') {
      const gateErr = await platformLlmGate(agentId, agentChainLabel, llm, 'api_key')
      if (gateErr) return gateErr
    }
    reply =
      llm.mode === 'byok'
        ? await collectGuestChat(agentId, input, agentChain, llm.key, caller.walletAddress)
        : await collectPlatformChat(agentId, input, agentChain, llm)
  }

  return {
    agentId,
    chain: agentChainLabel,
    payment: free ? 'free' : 'subscription',
    identityLevel: 'api_key',
    ...(reply as Record<string, unknown>),
  }
}
