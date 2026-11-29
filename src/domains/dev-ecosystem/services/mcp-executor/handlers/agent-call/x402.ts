// ---------------------------------------------------------------------------
// Actora Gateway — actora_agent_call: x402 paid-guest branch
// ---------------------------------------------------------------------------
// quote → Keel gate / challenge → settle → execution → receipt.
// ---------------------------------------------------------------------------

import { config } from '../../../../../../config'
import {
  actora402Challenge,
  keelX402Accepts,
  quoteActora402,
  settleActora402,
} from '../../../../../../entries/u3-http-clients/payments'
import { loopErrorText } from '../../chat'
import { recordX402Receipt, x402Reason } from '../../payment'
import type { ToolCtx } from '../../types'

export async function handleX402Call(
  ctx: ToolCtx,
  params: {
    agentId: number
    input: string
    agentChain: string
    agentChainLabel: string
    runGuest: () => Promise<unknown>
  },
): Promise<unknown> {
  const { agentId, agentChain, agentChainLabel, runGuest } = params
  const quote = await quoteActora402(agentId, agentChain)
  if (!quote.ok) {
    return {
      error: x402Reason(quote.code),
      identityLevel: 'L0',
      agentId,
      chain: agentChainLabel,
      message: quote.message,
      authorizeUrl: `${config.oauthIssuer}/marketplace/agent/${agentId}`,
    }
  }
  const q = quote.quote

  // Keel 托管轨（仅 Base USDC）：由 Keel 验签、代付 gas、扣次并回执。
  // 挑战的收款方是开发者登记的 payTo（未登记则直接拒绝，不回落平台地址）。
  const gate = ctx.paymentGate
  const gateResult = gate
    ? await gate(q, ctx.resourceUrl ?? `${config.oauthIssuer}/mcp?agentId=${agentId}`)
    : null
  if (gateResult?.action === 'quota_exhausted') {
    return {
      error: 'x402_settlement_quota_exhausted',
      identityLevel: 'L0',
      agentId,
      chain: agentChainLabel,
      remaining: gateResult.remaining,
      message:
        '月度 x402 代播结算额度已用尽（不扣款、不下发支付挑战）。' +
        '请升级套餐或联系平台扩容后重试。',
      developerActionUrl: `${config.oauthIssuer}/user/billing`,
    }
  }
  if (gateResult?.action === 'daily_limit') {
    return {
      error: 'x402_daily_limit_exceeded',
      identityLevel: 'L0',
      agentId,
      chain: agentChainLabel,
      used: gateResult.used,
      limit: gateResult.limit,
      message:
        `该租户今日 x402 结算次数已达上限（${gateResult.used}/${gateResult.limit}），` +
        '不扣款、不下发支付挑战。请次日重试或提升日上限。',
      developerActionUrl: `${config.oauthIssuer}/user/billing`,
    }
  }
  if (gateResult?.action === 'rate_limited') {
    return {
      error: 'rate_limited',
      identityLevel: 'L0',
      agentId,
      chain: agentChainLabel,
      retryAfter: gateResult.retryAfter,
      message: '该 Agent 请求过于频繁（每分钟结算次数超限），请稍后重试。',
    }
  }
  if (gateResult?.action === 'payee_unavailable') {
    // 查库失败等系统级异常：失败关闭，既不改走平台地址也不下发挑战。
    return {
      error: 'x402_payee_unavailable',
      identityLevel: 'L0',
      agentId,
      chain: agentChainLabel,
      message: '收款方信息暂时不可用（系统异常），本次未生成支付挑战，请稍后重试。',
      retryable: true,
    }
  }
  if (gateResult?.action === 'payee_not_configured') {
    // 未登记收款地址：x402 直接停用，不回落到平台地址代收。
    return {
      error: 'x402_payee_not_configured',
      identityLevel: 'L0',
      agentId,
      chain: agentChainLabel,
      message:
        '该开发者尚未登记 x402 收款地址，按次付费暂不可用（平台不代收）。' +
        '请开发者在 Billing 页面登记收款地址后重试。',
      developerActionUrl: `${config.oauthIssuer}/user/billing`,
    }
  }
  if (gateResult?.action === 'payee_not_ready') {
    // 租户配了自己的收款地址但 Keel listing 还没通过：此时不能收钱。
    return {
      error: 'x402_payee_not_ready',
      identityLevel: 'L0',
      agentId,
      chain: agentChainLabel,
      payTo: gateResult.payTo,
      listingStatus: gateResult.status,
      message:
        '开发者收款地址尚未完成 Keel 登记（listing 未 approved），暂不可付款。' +
        '请开发者到 Billing 页面重新登记后重试。',
      developerActionUrl: `${config.oauthIssuer}/user/billing`,
    }
  }
  if (gateResult?.action === 'challenge') {
    const payeeCtx = gateResult.payee ?? {
      payTo: config.keelX402PayTo,
      includeSolana: Boolean(config.keelX402SolanaPayTo),
    }
    return {
      error: 'payment_required',
      identityLevel: 'L0',
      agentId,
      chain: agentChainLabel,
      keelGate: gateResult,
      paymentRequired: {
        agentId,
        chain: agentChainLabel,
        network: `eip155:${q.chainId}`,
        payTo: payeeCtx.payTo,
        token: q.asset,
        tokenSymbol: 'USDC',
        tokenDecimals: q.decimals,
        amountWei: q.amount.toString(),
        priceUsdCents: q.priceUsdCents,
        ...(q.priceVersion ? { priceVersion: q.priceVersion } : {}),
        // 标准 v2 accept 列表（Base EIP-3009 + Solana SVM）；客户端按能力选择。
        accepts: keelX402Accepts(q.amount.toString(), payeeCtx),
      },
      instructions:
        'Retry with an x402 client: send PAYMENT-SIGNATURE (Base USDC EIP-3009 or Solana USDC SVM) ' +
        'or pay first and send the tx hash via X-PAYMENT.',
    }
  }
  if (gateResult?.action === 'pass') {
    const startedAt = Date.now()
    let reply: unknown
    try {
      reply = await runGuest()
    } catch (err) {
      // 钱已收、执行抛错：不补偿，只记一条 error 回执（声誉）。
      recordX402Receipt(gateResult.settled, agentId, 'error', Date.now() - startedAt)
      throw err
    }
    const failed = loopErrorText(reply) !== null
    recordX402Receipt(
      gateResult.settled,
      agentId,
      failed ? 'error' : 'ok',
      Date.now() - startedAt,
    )
    return {
      agentId,
      chain: agentChainLabel,
      network: `eip155:${q.chainId}`,
      payment: 'x402',
      identityLevel: 'L0',
      amountWei: q.amount.toString(),
      keelReceiptHeaders: gateResult.headers ?? {},
      ...(reply as Record<string, unknown>),
    }
  }

  const paymentTx =
    (typeof ctx.args.payment_tx === 'string' && ctx.args.payment_tx.trim()) || ctx.paymentTx || ''

  if (!paymentTx) {
    return {
      error: 'payment_required',
      identityLevel: 'L0',
      agentId,
      chain: agentChainLabel,
      x402: actora402Challenge(
        q,
        ctx.resourceUrl ?? `${config.oauthIssuer}/mcp?agentId=${agentId}`,
      ),
      paymentRequired: {
        agentId,
        chain: agentChainLabel,
        network: `eip155:${q.chainId}`,
        payTo: q.payTo,
        token: q.asset,
        tokenSymbol: 'USDC',
        tokenDecimals: q.decimals,
        amountWei: q.amount.toString(),
        priceUsdCents: q.priceUsdCents,
        ...(q.priceVersion ? { priceVersion: q.priceVersion } : {}),
      },
      authorizeUrl: `${config.oauthIssuer}/marketplace/agent/${agentId}`,
      instructions:
        `Transfer ${q.amount.toString()} USDC base units ($${(q.priceUsdCents / 100).toFixed(2)}) ` +
        `on ${agentChainLabel} to ${q.payTo}, then call this tool again with payment_tx=<txHash> ` +
        '(or the X-PAYMENT header). One transaction covers exactly one call.',
    }
  }

  const settled = await settleActora402(paymentTx, q)
  if (!settled.ok) {
    return {
      error: x402Reason(settled.code),
      identityLevel: 'L0',
      agentId,
      chain: agentChainLabel,
      message: settled.message,
      retryHint:
        settled.code === 'PAYMENT_TX_USED'
          ? 'Each transaction pays for one call — send a new USDC transfer and retry with its tx hash.'
          : 'Check that the transfer went to payTo for at least amountWei on this chain, then retry with its tx hash.',
    }
  }

  const startedAt = Date.now()
  const settledReceipt = {
    chain: agentChain,
    txHash: paymentTx.trim().toLowerCase(),
    payer: settled.payer,
    amountWei: settled.amount.toString(),
    payTo: q.payTo,
  }
  let reply: unknown
  try {
    reply = await runGuest()
  } catch (err) {
    recordX402Receipt(settledReceipt, agentId, 'error', Date.now() - startedAt)
    throw err
  }
  const failed = loopErrorText(reply) !== null
  recordX402Receipt(settledReceipt, agentId, failed ? 'error' : 'ok', Date.now() - startedAt)
  return {
    agentId,
    chain: agentChainLabel,
    network: `eip155:${q.chainId}`,
    payment: 'x402',
    identityLevel: 'L0',
    amountWei: settled.amount.toString(),
    payer: settled.payer,
    txHash: paymentTx.trim().toLowerCase(),
    refId: settled.refId,
    ...(reply as Record<string, unknown>),
  }
}
