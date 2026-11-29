// ---------------------------------------------------------------------------
// Actora Gateway — Shared error/chain helpers for the payments router
// ---------------------------------------------------------------------------

import type { Response } from 'express'
import { isPaymentError } from '@keelcodes/payments'
import type { ChainKey } from '@keelcodes/payments'
import { PaymentIntentError } from '../../services/payment-intents'
import { PlatformOrderError } from '../../services/platform-orders'
import { DepositAddressError } from '../../services/deposit-addresses'
import { isSettlementChain } from '../../lib/stablecoins'
import { PAYMENT_CHAINS, normalizeChainIn, x402ChainKey } from '../../services/chain-config'

/** Stripe 对单次收款的最低金额（美分）。 */
export const STRIPE_MIN_CENTS = 50

/**
 * 支付 rail 的链归一化（#12）：用户传来的 chain 必须落在引擎已注册的链白名单内；
 * 未识别/未开通 → 抛 400，**不再**静默降级成 内部测试链（曾把 ?chain=bsc 当成
 * 内部测试链 去校验与结算）。省略 chain 时用 x402ChainKey()（配置默认链）。
 */
export function resolveChain(slot?: string): ChainKey {
  const chain = normalizeChainIn(slot, PAYMENT_CHAINS, x402ChainKey())
  if (!chain) {
    throw new PaymentIntentError(400, `Unsupported chain "${String(slot)}" (use ${PAYMENT_CHAINS.join(' | ')})`)
  }
  return chain
}

export function sendPaymentError(res: Response, err: unknown): boolean {
  if (err instanceof PaymentIntentError) {
    res.status(err.status).json({ error: err.message })
    return true
  }
  if (isPaymentError(err)) {
    switch (err.code) {
      case 'PROVIDER_ERROR':
        res.status(502).json({ error: 'Payment provider error' })
        return true
      case 'NOT_CONFIGURED':
        res.status(503).json({ error: err.message })
        return true
      default:
        // Respect the module's suggested status (401/404/422/…), fall back to 400.
        res.status(err.status >= 400 && err.status < 600 ? err.status : 400).json({ error: err.message })
        return true
    }
  }
  return false
}

export function sendPlatformError(res: Response, err: unknown): boolean {
  if (err instanceof PlatformOrderError || err instanceof DepositAddressError) {
    res.status(err.status).json({ error: err.message })
    return true
  }
  return false
}

/** 平台订单只支持结算资产注册表覆盖的三条 EVM 链。 */
export function resolvePlatformChain(slot: unknown): 'bsc' | 'ethereum' | 'base' {
  const chain = resolveChain(slot === undefined || slot === null ? undefined : String(slot))
  if (!isSettlementChain(chain)) {
    throw new PlatformOrderError(400, 'platform orders are only supported on bsc | ethereum | base')
  }
  return chain
}
