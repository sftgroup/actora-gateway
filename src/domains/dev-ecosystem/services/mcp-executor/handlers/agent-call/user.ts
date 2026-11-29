// ---------------------------------------------------------------------------
// Actora Gateway — actora_agent_call: registered-user (JWT) branch
// ---------------------------------------------------------------------------

import { randomUUID } from 'node:crypto'
import { canAccessAgentOrPay } from '../../../../../../entries/u3-http-clients/payments'
import { collectChat } from '../../chat'
import { walletFromAccessToken } from '../../gateway-client'
import { paymentRequiredResponse } from '../../payment'
import type { ToolCtx } from '../../types'

export async function handleUserCall(
  ctx: ToolCtx,
  params: {
    agentId: number
    input: string
    token: string
    agentChainLabel: string
    free: boolean
  },
): Promise<unknown> {
  const { agentId, input, token, agentChainLabel, free } = params
  const wallet = walletFromAccessToken(token)
  if (!wallet) return { error: 'access_token is invalid or expired' }

  // refId 是幂等键：授权后重试必须复用同一个，否则会二次扣费。
  const refId = (typeof ctx.args.refId === 'string' && ctx.args.refId.trim()) || `mcp:${randomUUID()}`
  const headers = { Authorization: `Bearer ${token}` }

  // 已登录但 Agent 免费：不需要任何订阅 / 授权，也不产生扣费。
  if (free) {
    const reply = await collectChat(headers, { message: input, agentId })
    return {
      agentId,
      chain: agentChainLabel,
      refId,
      payment: 'free',
      amountWei: '0',
      ...(reply as Record<string, unknown>),
    }
  }

  const access = await canAccessAgentOrPay(wallet, agentId, { refId, chain: ctx.ck })
  if (!access.allowed) return paymentRequiredResponse(agentId, ctx.ck, refId, access)

  const reply = await collectChat(headers, { message: input, agentId })
  return {
    agentId,
    chain: agentChainLabel,
    refId,
    payment: access.mode,
    amountWei: access.amountWei,
    ...(reply as Record<string, unknown>),
  }
}
