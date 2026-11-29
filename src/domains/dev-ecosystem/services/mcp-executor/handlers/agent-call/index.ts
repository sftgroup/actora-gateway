// ---------------------------------------------------------------------------
// Actora Gateway — actora_agent_call orchestration
// ---------------------------------------------------------------------------
// Branch order:
//   1. agentId < 0            → platform agents (plan / API key gating)
//   2. !token && apiKeyTenant → wallet-less B-end tenant (subscription)
//   3. !token                 → L0 guest (free, or x402 paid)
//   4. token                  → registered user (JWT)
// ---------------------------------------------------------------------------

import { CHAIN_LABELS } from '../../chains'
import { isFreeAgent } from '../../../../../../entries/u3-http-clients/identity-market'
import { resolveCallChain } from '../../platform-llm'
import type { ToolHandler } from '../../types'
import { handleApiKeyCall, handlePlatformAgentCall } from './platform'
import { handleGuestCall } from './guest'
import { handleUserCall } from './user'

export const agentCallHandler: ToolHandler = async (ctx) => {
  const { args } = ctx
  const agentId = Number(args.agentId)
  if (!Number.isInteger(agentId) || agentId === 0) {
    return { error: 'agentId must be a non-zero integer' }
  }
  const input = typeof args.input === 'string' ? args.input.trim() : ''
  if (!input) return { error: 'input is required' }

  const token = typeof args.access_token === 'string' ? args.access_token.trim() : ''

  // ── 平台自营 Agent（central / 负 ID）：纳入平台月套餐 ──────────────
  if (agentId < 0) {
    return handlePlatformAgentCall(ctx, agentId, input, token)
  }

  // 免费口径按 Agent 真实存在的链判定，不信任调用方传的 chain。
  // 响应里的链名也跟随判定所用链，避免省略 chain 时回显默认的 BSC 却实际调了别的链。
  const agentChain = await resolveCallChain(agentId)
  const agentChainLabel =
    CHAIN_LABELS[agentChain as 'bsc' | 'ethereum' | 'base'] ?? ctx.chainLabel
  const free = await isFreeAgent(agentId, agentChain)

  // 无钱包订阅者（X-Api-Key）
  if (!token && ctx.apiKeyTenant) {
    return handleApiKeyCall(ctx, {
      agentId,
      input,
      agentChain,
      agentChainLabel,
      free,
      caller: ctx.apiKeyTenant,
    })
  }

  // L0 游客（没有 access_token）
  if (!token) {
    return handleGuestCall(ctx, { agentId, input, agentChain, agentChainLabel, free })
  }

  // 登录态（JWT）
  return handleUserCall(ctx, { agentId, input, token, agentChainLabel, free })
}
