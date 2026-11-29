// ---------------------------------------------------------------------------
// Actora Gateway — MCP executor payment helpers
// ---------------------------------------------------------------------------

import type { Actora402ErrorCode } from '../../../../entries/u3-http-clients/payments'
import type { A2AAccessResult } from '../../../../entries/u3-http-clients/payments'
import { issueX402CallReceipt } from '../../../../entries/u3-http-clients/trust'
import type { PaymentGateSettled } from './types'

/** 花费策略判定码 → paymentRequired.reason（对客户端稳定，不随策略实现变化）。 */
export function perCallReason(access: A2AAccessResult): string {
  switch (access.spendCode) {
    case 'NO_SESSION_AUTH':
    case 'PER_CALL_TOKEN_NOT_AUTHORIZED':
      return 'no_spend_session'
    case 'PER_CALL_TOKEN_CAP_EXCEEDED':
      return 'budget_exhausted'
    case 'PER_CALL_PRICE_NOT_CONFIGURED':
      return 'per_call_price_not_configured'
    case 'PAYOUT_NOT_CONFIGURED':
      return 'payout_not_configured'
    default:
      return access.insufficient ? 'budget_exhausted' : 'payment_not_available'
  }
}

/**
 * x402 直付判定码 → 对客户端稳定的 error 码（与 perCallReason 同风格）。
 */
export function x402Reason(code: Actora402ErrorCode): string {
  switch (code) {
    case 'AGENT_NOT_FOUND': return 'agent_not_found'
    case 'X402_CHAIN_UNSUPPORTED': return 'x402_chain_unsupported'
    case 'PER_CALL_PRICE_NOT_CONFIGURED': return 'per_call_price_not_configured'
    case 'PAYOUT_NOT_CONFIGURED': return 'payout_not_configured'
    case 'USDC_NOT_CONFIGURED': return 'usdc_not_configured'
    case 'PAYMENT_TX_USED': return 'payment_tx_used'
    case 'PAYMENT_INVALID': return 'payment_invalid'
    default: return 'payment_not_available'
  }
}

/**
 * 统一的付费要求响应（M6）：无 session / 预算不足 / 未定价时给出可操作信息，
 * 而不是裸错误。顶层的 `error` 会让 MCP 客户端把内容标记为 isError。
 */
export function paymentRequiredResponse(
  agentId: number,
  chainKey: string,
  refId: string,
  access: A2AAccessResult
): Record<string, unknown> {
  const reason = perCallReason(access)
  if (!access.payment) {
    return {
      error: reason,
      message: access.reason ?? 'Payment is required for this agent',
      agentId,
      refId,
      spendCode: access.spendCode ?? null,
    }
  }
  const p = access.payment
  return {
    error: 'payment_required',
    message: access.reason ?? 'Payment authorization is required before this call',
    paymentRequired: {
      reason,
      agentId,
      refId,
      network: p.network ?? chainKey,
      payTo: p.payTo,
      token: p.token,
      tokenSymbol: p.tokenSymbol,
      tokenDecimals: p.tokenDecimals,
      amountWei: p.priceWei,
      priceUsdCents: p.priceUsdCents,
      spendCode: access.spendCode ?? null,
    },
  }
}

/**
 * x402 付费调用结束后签发回执（声誉）：ok / error 都记，绝不阻断调用。
 * 付款成功但执行失败不补偿，只影响市场卡片的成功率。
 */
export function recordX402Receipt(
  settled: PaymentGateSettled | undefined,
  agentId: number,
  status: 'ok' | 'error',
  latencyMs: number,
): void {
  if (!settled) return
  void issueX402CallReceipt({
    chain: settled.chain,
    agentId,
    payer: settled.payer,
    amountWei: settled.amountWei,
    payTo: settled.payTo,
    txHash: settled.txHash,
    status,
    latencyMs,
  }).catch(() => undefined)
}
