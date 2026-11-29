// ---------------------------------------------------------------------------
// Actora Gateway — x402 pay-per-request (thin layer over the payments engine)
// ---------------------------------------------------------------------------
// All verification / balance / deduct logic now lives in the generic
// @0xinfrax/payments engine (X402Adapter + injected Actora store). This file
// only keeps the express middleware and the legacy export surface used by
// routes, so callers (`x402Guard`, `routes/x402.ts`) are unchanged.
// ---------------------------------------------------------------------------

import { randomUUID } from 'node:crypto'
import { Request } from 'express'
import type { ChainKey, X402PaymentRequired, X402PaymentPayload } from '@keelcodes/payments'
import { NATIVE_ASSET, decodeHeader, encodeHeader } from '@keelcodes/payments'
import { config } from '../config'
import {
  CHAINS,
  SETTLEMENT_CHAINS,
  normalizeChainIn,
  x402ChainKey,
  x402CollectorFor,
  type ChainKey as GatewayChainKey,
} from './chain-config'
import { log } from './chain-data-reader'
import { paymentsService } from './payments'
import { actoraPaymentStore } from './payments-bridge'

/** Resolve which chain x402 payments are verified on (default chain). */
function resolveChain(): ChainKey {
  return (paymentsService.x402?.chain() as GatewayChainKey | undefined) ?? x402ChainKey()
}

/**
 * P6.1：请求指定的收款链。
 *   取值优先级：`X-Payment-Chain` 头 > `?chain=` > body.chain > 默认链。
 * 返回 null 表示链名非法/未注册（调用方必须 400，不得回退默认链）。
 */
export function chainFromRequest(req: Request): ChainKey | null {
  const raw =
    (req.headers['x-payment-chain'] as string | undefined) ??
    (req.query?.chain as string | undefined) ??
    (req.body as { chain?: unknown } | undefined)?.chain
  return normalizeChainIn(raw, SETTLEMENT_CHAINS, resolveChain() as GatewayChainKey)
}

/** 该链是否已配置收款人（缺配 → 调用方 409 NOT_CONFIGURED）。 */
export function chainCollectorConfigured(chain: ChainKey): boolean {
  return x402CollectorFor(chain as GatewayChainKey) !== null
}

/** 已开通的逐链收款配置（发现面：/x402/info、能力协商）。 */
export function collectorEntries(): Array<{
  chain: string
  payTo: string
  priceWei: string
  maxAmountWei: string
  source: 'per-chain' | 'default'
}> {
  const fromEngine = paymentsService.x402?.collectorEntries?.() ?? []
  return fromEngine.map((entry) => ({
    chain: entry.chain,
    payTo: entry.payTo,
    priceWei: entry.priceWei,
    maxAmountWei: entry.maxAmountWei,
    source: (x402CollectorFor(entry.chain as GatewayChainKey)?.source ?? 'default') as 'per-chain' | 'default',
  }))
}

/** 单次价格（wei）。传 chain 时取该链 collector（未配置会抛 NOT_CONFIGURED）。 */
export function priceWei(chain?: ChainKey): bigint {
  if (chain) return paymentsService.x402?.priceWei(chain) ?? 0n
  return paymentsService.x402?.priceWei() ?? 0n
}

/** HTTP 402 response headers per the x402 protocol (v2 challenge + v1 compat). */
export function paymentRequired(res: { status: (code: number) => any; set: (h: Record<string, string>) => any }, chain: ChainKey, resource?: string) {
  res.status(402)
  res.set(paymentsService.x402?.paymentRequiredHeaders(resource, chain) ?? {})
}

/**
 * x402 v2 challenge (`{ x402Version: 2, resource, accepts[] }`) for a resource.
 * `accepts[]` carries every payable option — native (exact) plus each configured
 * stablecoin (USDC / USDT). 引擎未配置时回落单条原生币 accept，保证 402 契约
 * 在前端始终可解析。
 *
 * `opts.payTo` 覆盖每个 accept 的收款方：agent 维度的发现面必须和顶层 `payTo`
 * 一致（直付开发者），否则按 `accepts[]` 付款的客户端会把钱打进平台 collector。
 */
export function paymentRequiredChallenge(
  chain: ChainKey,
  resource?: string,
  opts?: { payTo?: string },
): X402PaymentRequired {
  const base = buildChallenge(chain, resource)
  if (!opts?.payTo) return base
  const payTo = opts.payTo
  return { ...base, accepts: base.accepts.map((accept) => ({ ...accept, payTo })) }
}

function buildChallenge(chain: ChainKey, resource?: string): X402PaymentRequired {
  if (paymentsService.x402) return paymentsService.x402.paymentRequired(resource, chain)
  const slot = chain as GatewayChainKey
  return {
    x402Version: 2,
    ...(resource ? { resource: { url: resource } } : {}),
    accepts: [
      {
        scheme: 'exact',
        network: `eip155:${CHAINS[slot].chainId}`,
        amount: priceWei(chain).toString(),
        asset: NATIVE_ASSET,
        payTo: x402CollectorFor(slot)?.payTo ?? config.x402PayTo,
        maxTimeoutSeconds: 300,
      },
    ],
  }
}

/** 已配置的稳定币收款选项（发现面：/x402/info）。 */
export function stablecoinEntries(chain: ChainKey) {
  return paymentsService.x402?.stablecoinEntries(chain) ?? []
}

/**
 * Verify an on-chain native transfer to the platform wallet and record a
 * receipt (tx_hash idempotent). No balance ledger is credited — funds move
 * directly to the recipient; this is only the replay/idempotency anchor.
 *
 * @returns settled amount in wei, or null when the tx is not a valid payment.
 */
export async function verifyAndCredit(txHash: string, chain?: ChainKey): Promise<bigint | null> {
  // payments 0.3.0：PaymentsService.verifyPayment 下沉到 X402Adapter.verifyAndCredit。
  const verified = (await paymentsService.x402?.verifyAndCredit(txHash, chain)) ?? null
  return verified ? BigInt(verified.creditedWei) : null
}

/**
 * Core x402 pay-per-request gate for a single request. Resolution order:
 *   1. `PAYMENT-SIGNATURE` (x402 v2, EIP-712 + native verifyOnly)
 *   2. `X-PAYMENT: <txHash>` (v1, verify-and-allow)
 *   3. reply HTTP 402 with the v2 challenge headers
 *
 * 预充值余额轨道已下线：不按地址余额扣减，也不再有「先充值再调用」。
 * 凭据（v2 funding tx / v1 txHash）只作为一次性回执：同一 tx 不可重复换取多次访问
 * （`x402_payments` 幂等锚点即重放闸门）。按次自动代扣已随 AA 下线，未订阅一律 402。
 *
 * @returns `true` when the request is paid through (also sets `req.x402Access`
 *          so downstream business checks can exempt the caller), or `false`
 *          after replying HTTP 402 with the payment challenge.
 */
export async function x402Satisfied(req: Request, res: any): Promise<boolean> {
  // P6.1：链可由调用方指定（X-Payment-Chain / ?chain= / body.chain）。
  // 非法链名 → 400；合法但该链未配收款人 → 409 NOT_CONFIGURED（不回落默认链）。
  const chain = chainFromRequest(req)
  if (!chain) {
    res.status(400).json({ error: 'INVALID_CHAIN', message: `chain must be one of: ${SETTLEMENT_CHAINS.join(' | ')}` })
    return false
  }
  if (!chainCollectorConfigured(chain)) {
    res.status(409).json({
      error: 'NOT_CONFIGURED',
      message: `x402 collector not configured for chain "${chain}" (set X402_${String(chain).toUpperCase()}_PAY_TO / _PRICE_WEI)`,
    })
    return false
  }
  const headerPayment = String(req.headers['x-payment'] ?? '')
  const sigHeader = String(req.headers['payment-signature'] ?? '')

  // ── v2: PAYMENT-SIGNATURE (EIP-712 proof + native verifyOnly tx) ───────
  if (sigHeader && paymentsService.x402) {
    const payload = (() => {
      try {
        return decodeHeader<X402PaymentPayload>(sigHeader)
      } catch {
        return null
      }
    })()
    const fundingTx = payload?.payload?.txHash?.toLowerCase()
    // 一次性回执：funding tx 已换过访问 → 直接拒绝重放（余额账本已下线，不再逐次扣减）。
    if (fundingTx && (await actoraPaymentStore.isCreditRecorded(fundingTx))) {
      log.warn(`x402Guard rejected PAYMENT-SIGNATURE: funding tx already consumed (tx=${fundingTx})`)
    } else {
      const expected = paymentsService.x402.paymentRequired(String(req.originalUrl), chain)
      const result = await paymentsService.x402.verifyPaymentSignature(sigHeader, expected)
      if (result) {
        res.set('payment-response', encodeHeader({
          status: 'success',
          reference: `req:${randomUUID()}`,
          settledAmount: result.settledAmount.toString(),
          network: paymentsService.x402.network(result.chain ?? chain),
          payer: result.payer,
        }))
        log.info(`x402Guard allow via PAYMENT-SIGNATURE (scheme=${result.accepted.scheme}, amount=${result.settledAmount}, payer=${result.payer.slice(0, 10)})`)
        // Mark paid-through so downstream access checks (e.g. agent-runs) exempt this caller
        ;(req as any).x402Access = true
        return true
      }
      log.warn('x402Guard rejected PAYMENT-SIGNATURE')
    }
  }
  // ── v1: X-PAYMENT ──────────────────────────────────────────────────────
  if (headerPayment) {
    // 同样按「一次性回执」处理：同一 tx 已消费过 → 拒绝重放。
    if (await actoraPaymentStore.isCreditRecorded(headerPayment)) {
      log.warn(`x402Guard rejected X-PAYMENT: tx already consumed (tx=${headerPayment})`)
    } else {
      const credited = await verifyAndCredit(headerPayment, chain)
      if (credited !== null) {
        log.info(`x402Guard allow via X-PAYMENT (tx=${headerPayment})`)
        ;(req as any).x402Access = true
        return true
      }
    }
  }
  log.info(`x402Guard 402 (resource=${String(req.originalUrl)})`)
  paymentRequired(res, chain, String(req.originalUrl))
  res.json(paymentRequiredChallenge(chain, String(req.originalUrl)))
  return false
}

/**
 * Express middleware for pay-per-request endpoints. Thin wrapper around
 * `x402Satisfied` — keeps the classic middleware signature for endpoints that
 * gate the whole route (e.g. `/api/v1/x402/echo`).
 */
export function x402Guard(req: Request, res: any, next: (err?: unknown) => void) {
  x402Satisfied(req, res)
    .then((ok) => {
      if (ok) next()
      // else: HTTP 402 was already sent by the gate
    })
    .catch((err) => {
      log.error(`x402Guard failed: ${(err as Error).message}`)
      next(err)
    })
}

/** Check x402 availability: enabled + pay-to wallet configured. */
export function x402Available(): boolean {
  return paymentsService.x402?.available() ?? false
}
