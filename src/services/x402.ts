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
import { createPublicClient, http, parseEventLogs } from 'viem'
import type { ChainKey, PaymentRequiredBody } from '@0xinfrax/payments'
import { NATIVE_ASSET, encodeHeader, escrowDepositAbi } from '@0xinfrax/payments'
import { config } from '../config'
import { CHAINS, x402ChainKey, x402EscrowFor, type ChainKey as GatewayChainKey } from './chain-config'
import { log } from './chain-data-reader'
import { paymentsService } from './payments'
import { actoraPaymentStore } from './payments-bridge'

/** Resolve which chain x402 payments are verified on. */
function resolveChain(): ChainKey {
  return (paymentsService.x402?.chain() as GatewayChainKey | undefined) ?? x402ChainKey()
}

export function priceWei(): bigint {
  return paymentsService.x402?.priceWei() ?? 0n
}

/** HTTP 402 response headers per the x402 protocol (v2 challenge + v1 compat). */
export function paymentRequired(res: { status: (code: number) => any; set: (h: Record<string, string>) => any }, _chain: ChainKey, resource?: string) {
  res.status(402)
  res.set(paymentsService.x402?.paymentRequiredHeaders(resource) ?? {})
}

/**
 * AX-7/PC-3: 结构化 402 body（前端可直接渲染付款卡片）。
 * 字段：priceWei / payTo / resource / resumeRef / mode（topup | subscribe）/ network / asset。
 * `resumeRef` 由宿主传入待付款闭环关联键（如 a2a paymentId）；`mode` 二选一。
 * 引擎未配置时回落最小 body，保证 402 契约在前端始终可解析。
 */
export function paymentRequiredBody(
  chain: ChainKey,
  resource?: string,
  opts?: { resumeRef?: string; mode?: 'topup' | 'subscribe' },
): PaymentRequiredBody {
  if (paymentsService.x402) return paymentsService.x402.paymentRequiredBody(resource ?? '', opts, chain)
  return {
    priceWei: priceWei().toString(),
    payTo: config.x402PayTo,
    resource: resource ?? '',
    resumeRef: opts?.resumeRef ?? '',
    mode: opts?.mode ?? 'topup',
    network: '',
    asset: NATIVE_ASSET,
  }
}

/** x402 / AA escrow 入账所需的链 RPC。未注册链一律拒绝（不回退到其他链）。 */
const X402_CHAIN_RPC: Record<string, { rpcUrl: string; chainId: number }> = {
  sepolia: { rpcUrl: CHAINS.sepolia.rpcUrl, chainId: CHAINS.sepolia.chainId },
  bsc: { rpcUrl: CHAINS.bsc.rpcUrl, chainId: CHAINS.bsc.chainId },
  ethereum: { rpcUrl: CHAINS.ethereum.rpcUrl, chainId: CHAINS.ethereum.chainId },
  base: { rpcUrl: CHAINS.base.rpcUrl, chainId: CHAINS.base.chainId },
}

/**
 * AA（ERC-4337）escrow 入账兜底。
 *
 * 上游引擎的三条校验（native / escrow / stablecoin）都建立在 **EOA 外层交易语义**上
 * （`tx.to == payTo|escrow`、payer = `tx.from`）。App 侧走 Kernel 智能账户 + bundler 时，
 * 外层 tx 的 `to` 是 EntryPoint、`from` 是 bundler/relayer → 三条全部落空，App 内付款
 * 必然 422（生产 `x402_payments` 至今 10 个 payer 全为 EOA，可作为佐证）。
 *
 * 这里改以 **escrow 合约自身发出的 `Deposited` 事件**为凭据入账：事件按 `log.address`
 * 过滤，只有 escrow 合约能发出，比外层 `tx.to` 判定更强，且与付款方是 EOA 还是智能账户无关。
 * 仅处理原生币托管（`token == 0x0`）；ERC20 入金仍走上游 stablecoin 路径。
 * 入账按 tx_hash 幂等（`x402_payments` 主键）。
 *
 * ⚠️ 金额下限沿用全局单次价 `priceWei()`（与引擎各路径一致）。因此**订阅价低于
 * X402_PRICE_WEI 的套餐无法走 AA 通道**：单笔入账金额既要不低于 priceWei()（本条），
 * 又要不低于套餐价（payments-bridge.subscribeX402），故 AA 可用的前提是
 * 套餐价 ≥ X402_PRICE_WEI。
 */
async function creditAaEscrowDeposit(txHash: string, chain: ChainKey): Promise<bigint | null> {
  const escrow = (x402EscrowFor(chain as GatewayChainKey) || '').toLowerCase()
  const target = X402_CHAIN_RPC[chain]
  if (!escrow || !target?.rpcUrl) return null
  try {
    const client = createPublicClient({ transport: http(target.rpcUrl) })
    const receipt = await client
      .getTransactionReceipt({ hash: txHash as `0x${string}` })
      .catch(() => null)
    if (!receipt || receipt.status !== 'success') return null
    const logs = parseEventLogs({
      abi: escrowDepositAbi,
      eventName: 'Deposited',
      logs: receipt.logs.filter((l) => l.address.toLowerCase() === escrow),
    })
    if (logs.length === 0) return null
    const { user, amount, token } = logs[0].args
    if (String(token).toLowerCase() !== NATIVE_ASSET) return null
    if (amount < priceWei()) return null
    await actoraPaymentStore.credit({
      reference: txHash.toLowerCase(),
      payer: String(user).toLowerCase(),
      amountWei: amount.toString(),
      asset: NATIVE_ASSET,
      chainId: target.chainId,
    })
    log.info(`x402 AA escrow credit (tx=${txHash}, payer=${user}, amount=${amount})`)
    return amount
  } catch (err) {
    log.warn(`x402 AA escrow verify failed: ${(err as Error).message}`)
    return null
  }
}

/**
 * Verify an on-chain native transfer to the platform wallet and credit the
 * sender's balance. Idempotent per tx_hash.
 *
 * 先走引擎（EOA 语义三路径）；落空再走 `creditAaEscrowDeposit` 兜底智能账户（UserOp）入金。
 * @returns credited amount in wei, or null when the tx is not a valid payment.
 */
export async function verifyAndCredit(txHash: string, chain?: ChainKey): Promise<bigint | null> {
  // payments 0.3.0：PaymentsService.verifyPayment 下沉到 X402Adapter.verifyAndCredit。
  const verified = (await paymentsService.x402?.verifyAndCredit(txHash, chain)) ?? null
  if (verified) return BigInt(verified.creditedWei)
  return creditAaEscrowDeposit(txHash, chain ?? resolveChain())
}

/** Current balance (wei) of an address. */
export async function balanceOf(address: string): Promise<bigint> {
  return paymentsService.balanceOf(address)
}

/** Deduct one payment unit; returns true when the balance covered it. */
export async function deduct(address: string, amount = priceWei()): Promise<boolean> {
  return paymentsService.deduct(address, amount)
}

/**
 * Core x402 pay-per-request gate for a single request. Resolution order:
 *   1. `PAYMENT-SIGNATURE` (x402 v2, EIP-712 + native verifyOnly)
 *   2. `X-PAYMENT: <txHash>` (v1, verify-and-allow)
 *   3. ledger balance → deduct one unit
 *   4. reply HTTP 402 with the v2 challenge headers
 * `identity` is the charging dimension for the balance path (e.g. tenant
 * api-key holder / end user).
 *
 * @returns `true` when the request is paid through (also sets `req.x402Access`
 *          so downstream business checks can exempt the caller), or `false`
 *          after replying HTTP 402 with the payment challenge.
 */
export async function x402Satisfied(req: Request, res: any): Promise<boolean> {
  const chain = resolveChain()
  const headerPayment = String(req.headers['x-payment'] ?? '')
  const sigHeader = String(req.headers['payment-signature'] ?? '')

  // ── v2: PAYMENT-SIGNATURE (EIP-712 proof + native verifyOnly tx) ───────
  if (sigHeader && paymentsService.x402) {
    const expected = paymentsService.x402.paymentRequired(String(req.originalUrl))
    const result = await paymentsService.x402.verifyPaymentSignature(sigHeader, expected)
    if (result && (await paymentsService.deduct(result.payer, result.settledAmount))) {
      res.set('payment-response', encodeHeader({
        status: 'success',
        reference: `req:${randomUUID()}`,
        settledAmount: result.settledAmount.toString(),
        network: paymentsService.x402.network(),
        payer: result.payer,
      }))
      log.info(`x402Guard allow via PAYMENT-SIGNATURE (scheme=${result.accepted.scheme}, amount=${result.settledAmount}, payer=${result.payer.slice(0, 10)})`)
      // Mark paid-through so downstream access checks (e.g. agent-runs) exempt this caller
      ;(req as any).x402Access = true
      return true
    }
    log.warn('x402Guard rejected PAYMENT-SIGNATURE')
  }
  // ── v1: X-PAYMENT ──────────────────────────────────────────────────────
  if (headerPayment) {
    const credited = await verifyAndCredit(headerPayment, chain)
    if (credited !== null) {
      log.info(`x402Guard allow via X-PAYMENT (tx=${headerPayment})`)
      ;(req as any).x402Access = true
      return true
    }
  }
  const identity = (String(req.headers['x-end-user-id'] ?? '') || String((req as any).user?.address ?? '')).toLowerCase()
  if (!identity) {
    paymentRequired(res, chain, String(req.originalUrl))
    res.json(paymentRequiredBody(chain, String(req.originalUrl)))
    return false
  }
  const balance = await balanceOf(identity)
  if (balance >= priceWei() && (await deduct(identity))) {
    log.info(`x402Guard allow via balance (identity=${identity}, remaining=${(balance - priceWei()).toString()})`)
    ;(req as any).x402Access = true
    return true
  }
  log.info(`x402Guard 402 (identity=${identity || 'unknown'}, balance=${balance.toString()})`)
  paymentRequired(res, chain, String(req.originalUrl))
  res.json(paymentRequiredBody(chain, String(req.originalUrl)))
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
