// ---------------------------------------------------------------------------
// Actora Gateway — MCP executor platform LLM gate
// ---------------------------------------------------------------------------

import { config } from '../../../../config'
import { checkAgentPlatformDailyCap, type PlatformLlmContext } from '../../../../entries/u3-http-clients/runtime'
import { resolveAgentAccess } from '../../../../entries/u3-http-clients/identity-market'
import { checkTenantQuota, readTenantQuotaLimits } from '../../../../entries/u3-http-clients/payments'

/**
 * P6 闸门：在收费（402）与执行之前检查 Agent 所有者租户的 token 额度 +
 * Agent 级日上限，避免匿名流量烧光所有者额度、或用户付款后无法执行。
 */
export async function platformLlmGate(
  agentId: number,
  chainLabel: string,
  ctx: PlatformLlmContext,
  identityLevel: 'L0' | 'api_key',
): Promise<Record<string, unknown> | null> {
  const limits = await readTenantQuotaLimits(ctx.ownerTenantId)
  const exceeded = await checkTenantQuota(ctx.ownerTenantId, limits)
  if (exceeded) {
    return {
      error: 'agent_platform_quota_exhausted',
      identityLevel,
      agentId,
      chain: chainLabel,
      limitType: exceeded.limitType,
      limit: exceeded.limit,
      used: exceeded.used,
      retryable: true,
      message:
        '该 Agent 使用平台 LLM 的 token 额度已用尽，本次不收费、不下发支付挑战。' +
        '请 Agent 所有者充值 token 包后重试。',
      developerActionUrl: `${config.oauthIssuer}/user/billing`,
    }
  }
  const capped = await checkAgentPlatformDailyCap(agentId, ctx.dailyLimit)
  if (capped) {
    return {
      error: 'agent_platform_daily_limit_exceeded',
      identityLevel,
      agentId,
      chain: chainLabel,
      used: capped.used,
      limit: capped.limit,
      retryable: true,
      message:
        `该 Agent 今日平台 LLM 调用已达上限（${capped.used}/${capped.limit}），` +
        '本次不收费、不下发支付挑战。请次日重试。',
      developerActionUrl: `${config.oauthIssuer}/user/billing`,
    }
  }
  return null
}

/**
 * 免费口径要按「Agent 真实存在的链」判定，不能信任调用方传的 chain：
 * 同一数字 ID 可同时存在于多条链，传错链会把付费 Agent 判成免费。
 */
export async function resolveCallChain(agentId: number): Promise<string> {
  return (await resolveAgentAccess('unknown', agentId)).chain
}
