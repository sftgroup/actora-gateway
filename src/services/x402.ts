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
import { createPublicClient, parseEventLogs } from 'viem'
import type { ChainKey, X402PaymentRequired, X402PaymentPayload } from '@keelcodes/payments'
import { NATIVE_ASSET, decodeHeader, encodeHeader, escrowDepositAbi } from '@keelcodes/payments'
import { config } from '../config'
import {
  CHAINS,
  rpcTransport,
  SETTLEMENT_CHAINS,
  normalizeChainIn,
  x402ChainKey,
  x402CollectorFor,
  x402EscrowFor,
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
  escrow: string | null
  source: 'per-chain' | 'default'
}> {
  const fromEngine = paymentsService.x402?.collectorEntries?.() ?? []
  return fromEngine.map((entry) => ({
    chain: entry.chain,
    payTo: entry.payTo,
    priceWei: entry.priceWei,
    maxAmountWei: entry.maxAmountWei,
    escrow: entry.escrow,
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
 * 回执按 tx_hash 幂等（`x402_payments` 主键），不再累加余额账本。
 *
 * ⚠️ 金额下限由调用方给定：按次走 `priceWei()`（与引擎各路径一致），订阅走 0
 * 再由 `payments-bridge.subscribeX402` 按计划价二次校验。因此在按次通道上，
 * 订阅价低于 `X402_PRICE_WEI` 的套餐走不通（两条下限叠加）。
 */
async function creditAaEscrowDeposit(txHash: string, chain: ChainKey, minWei: bigint): Promise<bigint | null> {
  const escrow = (x402EscrowFor(chain as GatewayChainKey) || '').toLowerCase()
  const target = X402_CHAIN_RPC[chain]
  if (!escrow || !target?.rpcUrl) return null
  try {
    const client = createPublicClient({ transport: rpcTransport(chain as GatewayChainKey) })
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
    if (amount < minWei) return null
    await actoraPaymentStore.credit({
      reference: txHash.toLowerCase(),
      payer: String(user).toLowerCase(),
      amountWei: amount.toString(),
      asset: NATIVE_ASSET,
      chainId: target.chainId,
    })
    log.info(`x402 AA escrow receipt (tx=${txHash}, payer=${user}, amount=${amount})`)
    return amount
  } catch (err) {
    log.warn(`x402 AA escrow verify failed: ${(err as Error).message}`)
    return null
  }
}

/**
 * Verify an on-chain native transfer to the platform wallet and record a
 * receipt (tx_hash idempotent). No balance ledger is credited — funds move
 * directly to the recipient; this is only the replay/idempotency anchor.
 *
 * 先走引擎（EOA 语义三路径）；落空再走 `creditAaEscrowDeposit` 兜底智能账户（UserOp）入金。
 * @returns settled amount in wei, or null when the tx is not a valid payment.
 */
export async function verifyAndCredit(txHash: string, chain?: ChainKey): Promise<bigint | null> {
  // payments 0.3.0：PaymentsService.verifyPayment 下沉到 X402Adapter.verifyAndCredit。
  const verified = (await paymentsService.x402?.verifyAndCredit(txHash, chain)) ?? null
  if (verified) return BigInt(verified.creditedWei)
  return creditAaEscrowDeposit(txHash, chain ?? resolveChain(), priceWei(chain ?? resolveChain()))
}

/**
 * 校验「付进 x402 托管金库」的入金并落幂等回执（默认下限 = 全局单次价）。
 * 订阅走 escrow 通道时由调用方传自己的金额下限（传 0 表示由计划价二次校验）。
 */
export async function verifyEscrowDeposit(
  txHash: string,
  chain: ChainKey,
  minWei: bigint = priceWei(chain),
): Promise<bigint | null> {
  return creditAaEscrowDeposit(txHash, chain, minWei)
}

/**
 * Core x402 pay-per-request gate for a single request. Resolution order:
 *   1. `PAYMENT-SIGNATURE` (x402 v2, EIP-712 + native verifyOnly)
 *   2. `X-PAYMENT: <txHash>` (v1, verify-and-allow)
 *   3. reply HTTP 402 with the v2 challenge headers
 *
 * 预充值余额轨道已下线：不按地址余额扣减，也不再有「先充值再调用」。
 * 凭据（v2 funding tx / v1 txHash）只作为一次性回执：同一 tx 不可重复换取多次访问
 * （`x402_payments` 幂等锚点即重放闸门）。按次付费由调用方以 session key 直付收款方
 * （见 agent-access-pay.ts）。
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
