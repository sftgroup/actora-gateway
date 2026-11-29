// ---------------------------------------------------------------------------
// Actora Gateway — Keel 托管 x402 结算记账
// ---------------------------------------------------------------------------
// Keel 的 `/x402/settle` 已完成「验签 + 代付 gas + 资金直达 payTo」，网关仍需
// 落本地账，供调用流水 / 对账 / 开发者分账：
//   · a2a_pay_log：`ref_id = x402:<txHash>`，与自研轨共用
//     `(payer, agent_id, ref_id)` 唯一键 —— 一笔交易只能换一次调用；
//   · x402_payments：链上回执（`tx_hash` 幂等）。
//
// 记账失败不阻塞已完成的调用（钱已经到账，不能把 200 变成 500），只告警。
// ---------------------------------------------------------------------------

import { config } from '../config'
import { getPool } from '../lib/db'
import { log } from './chain-data-reader'
import { actoraPaymentStore } from './payments-bridge'
import type { AgentX402Quote } from './agent-x402'

/** Keel `PAYMENT-RESPONSE` 回执结构（@keelcodes/x402-gate 生成）。 */
export interface KeelX402Receipt {
  success?: boolean
  transaction?: string
  payer?: string
  network?: string
  /** 原子单位字符串（USDC 6 位时 10000 = 0.01）。 */
  amount?: string
}

const EVM_TX_RE = /^0x[0-9a-fA-F]{64}$/
const EVM_ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/
/** Solana 交易签名：64 字节 base58（86–88 字符，大小写敏感）。 */
const SVM_SIGNATURE_RE = /^[1-9A-HJ-NP-Za-km-z]{86,88}$/
/** Solana 公钥：32 字节 base58（32–44 字符）。 */
const SVM_ADDRESS_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/
const SVM_NETWORK_PREFIX = 'solana:'

/** 回执归一化结果：实际结算网络 + 链上标识（EVM 小写，Solana 原样保留）。 */
export interface NormalizedKeelReceipt {
  chain: string
  txHash: string
  payer: string
}

/**
 * 按回执里的 `network` 归一化 tx/payer：EVM 走 `0x…`，Solana 走 base58。
 * 回执缺网络时按 EVM 处理（老 verify 轨只回 txHash）。
 * @returns null 表示 tx/payer 形态与网络不匹配，不能记账。
 */
export function normalizeKeelReceipt(
  quote: Pick<AgentX402Quote, 'chain'>,
  receipt: KeelX402Receipt,
): NormalizedKeelReceipt | null {
  const tx = String(receipt.transaction ?? '').trim()
  const payer = String(receipt.payer ?? '').trim()
  const network = String(receipt.network ?? '').trim().toLowerCase()

  if (network.startsWith(SVM_NETWORK_PREFIX)) {
    if (!SVM_SIGNATURE_RE.test(tx) || !SVM_ADDRESS_RE.test(payer)) return null
    return { chain: 'solana', txHash: tx, payer }
  }

  if (!EVM_TX_RE.test(tx) || !EVM_ADDRESS_RE.test(payer)) return null
  return { chain: quote.chain, txHash: tx.toLowerCase(), payer: payer.toLowerCase() }
}

/** 资金归属：`developer` = 直达开发者 payTo；`platform` = 平台自营 Agent 的平台地址。 */
export type X402Collector = 'developer' | 'platform'

/**
 * 记录一次 Keel 结算成功的调用。
 * 幂等：同一份回执重复调用只落一次账（唯一键 + `ON CONFLICT DO NOTHING`）。
 */
export async function recordKeelSettlement(
  quote: AgentX402Quote,
  receipt: KeelX402Receipt,
  collector: X402Collector = 'developer',
): Promise<void> {
  const normalized = normalizeKeelReceipt(quote, receipt)
  if (!normalized) {
    log.warn(
      `keel x402: 回执缺少有效 tx/payer，跳过记账 ` +
        `(agent=${quote.agentId} network=${receipt.network || 'none'} tx=${receipt.transaction || 'none'})`,
    )
    return
  }
  const { chain, txHash, payer } = normalized
  // Solana 结算时报价里的 asset 是 EVM USDC，需换成 SPL mint。
  const asset = chain === 'solana' ? config.keelX402SolanaUsdcMint : quote.asset

  let amount = quote.amount
  if (receipt.amount) {
    try {
      const parsed = BigInt(receipt.amount)
      if (parsed > 0n) amount = parsed
    } catch {
      log.warn(`keel x402: 回执 amount 非法（${receipt.amount}），按报价金额记账`)
    }
  }

  const inserted = await getPool().query(
    `INSERT INTO a2a_pay_log
       (payer, agent_id, amount_wei, ref_id, rail, token, price_usd_cents, chain, tx_hash, collector)
     VALUES ($1, $2, $3, $4, 'x402', $5, $6, $7, $8, $9)
     ON CONFLICT (payer, agent_id, ref_id) DO NOTHING`,
    [
      payer,
      quote.agentId,
      amount.toString(),
      `x402:${txHash}`,
      asset,
      quote.priceUsdCents,
      chain,
      txHash,
      collector,
    ],
  )
  if ((inserted.rowCount ?? 0) === 0) return

  // `x402_payments.chain_id` 是 EVM 链 id（INTEGER），Solana 无对应数值：
  // Solana 回执只落 a2a_pay_log（调用流水 / 对账主表），不写这张 EVM 回执表。
  if (chain !== 'solana') {
    await actoraPaymentStore
      .credit({
        reference: txHash,
        payer,
        amountWei: amount.toString(),
        asset: quote.asset,
        chainId: quote.chainId,
      })
      .catch((err) => {
        log.warn(`keel x402: 回执落库失败 (tx=${txHash}): ${(err as Error).message}`)
      })
  }

  log.info(
    `keel x402 settled: agent=${quote.agentId} chain=${chain} payer=${payer} ` +
      `amount=${amount.toString()} ($${(quote.priceUsdCents / 100).toFixed(2)}, tx=${txHash})`,
  )
}
