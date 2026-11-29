// ---------------------------------------------------------------------------
// Actora Gateway — 对外 x402 直付调用（MCP 内联 402 挑战）
// ---------------------------------------------------------------------------
// 口径（2026-11-07）：外部 x402 客户端按「402 挑战 → 自行转账到开发者
// payout_address → 携 txHash 重试」完成付费。平台**不经手、不托管、不代提交**，
// 因此只接受 txHash 凭证（不接受需要 relayer 的 PAYMENT-SIGNATURE / EIP-3009）。
//
//   · 结算资产固定 USDC（与按次定价 082 口径一致）；
//   · 单价 = `agent_listings.price_usd_cents`（未设置 = 不开放按次调用）；
//   · 收款方 = `agents.payout_address`（未配置 = 拒绝，绝不回落到平台账户）；
//   · 一笔交易只能换一次调用：`a2a_pay_log` 以 `ref_id = x402:<txHash>` 幂等，
//     写成功才落 `x402_payments` 回执。
//
// 「按次 ≠ x402」的边界仍成立：本文件只服务**外部 x402 客户端**（L0，无 JWT）。
// 登录用户的按次自动代扣（session key）已随 AA 下线，未订阅一律返回 402。
// ---------------------------------------------------------------------------

import { CHAINS } from './chain-config'
import { parseAgentChain, type AgentChainKey } from '../platform/lib/agent-chain-key'
import { usdCentsToTokenUnits } from '../platform/lib/money'
import { getPerCallPriceForPay } from './x402-per-call-price-rm'
import { agentPayeePort } from '../shared/contracts'
import { readErc20PaymentTo } from './x402-direct'
import { actoraPaymentStore } from './payments-bridge'
import { usdcFor } from '../lib/stablecoins'
import { getPool } from '../lib/db'
import { log } from './chain-data-reader'

export type Actora402ErrorCode =
  | 'AGENT_NOT_FOUND'
  | 'UNSUPPORTED_CHAIN'
  | 'X402_CHAIN_UNSUPPORTED'
  | 'PER_CALL_PRICE_NOT_CONFIGURED'
  | 'PAYOUT_NOT_CONFIGURED'
  | 'USDC_NOT_CONFIGURED'
  | 'PAYMENT_INVALID'
  | 'PAYMENT_TX_USED'

/** 本次调用的报价（单价 + 收款方 + 结算资产），挑战与结算共用同一份。 */
export interface Actora402Quote {
  agentId: number
  chain: AgentChainKey
  chainId: number
  payTo: string
  /** USDC 合约地址（小写）。 */
  asset: string
  decimals: number
  /** USDC 最小单位。 */
  amount: bigint
  priceUsdCents: number
  /** 按次定价副本版本（源表 updated_at 的微秒时间戳），用于回显与排障。 */
  priceVersion?: string
}

export type Actora402QuoteResult =
  | { ok: true; quote: Actora402Quote }
  | { ok: false; code: Actora402ErrorCode; message: string }

/** x402 v2 challenge（`accepts[]` 只给 USDC exact 方案）。 */
export interface Actora402Challenge {
  x402Version: 2
  resource: { url: string }
  accepts: Array<{
    scheme: 'exact'
    network: string
    amount: string
    asset: string
    payTo: string
    maxTimeoutSeconds: number
  }>
}

/**
 * 解析外部 x402 调用的报价。
 * @param chainInput Agent 真实存在的链（调用方不得信任客户端传的 chain）
 */
export async function quoteActora402(
  agentId: number,
  chainInput: string,
): Promise<Actora402QuoteResult> {
  const chain = parseAgentChain(chainInput)
  if (!chain) {
    return { ok: false, code: 'UNSUPPORTED_CHAIN', message: `unsupported settlement chain "${chainInput}"` }
  }
  // x402 只在 Base 提供：BSC / Ethereum 只有收款地址校验能力，无法完成
  // 标准 exact 结算（没有 facilitator 代付 / 回执），因此直接不开放，
  // 避免下发一个「付了也无法验证」的挑战。
  if (chain !== 'base') {
    return {
      ok: false,
      code: 'X402_CHAIN_UNSUPPORTED',
      message: `x402 仅在 Base 链提供，${chain} 上的 Agent 请使用订阅或普通按次调用`,
    }
  }

  const { rows } = await getPool().query(
    'SELECT 1 FROM agents WHERE chain = $1 AND id = $2 LIMIT 1',
    [chain, agentId],
  )
  if (rows.length === 0) {
    return { ok: false, code: 'AGENT_NOT_FOUND', message: `Agent #${agentId} not found on ${chain}` }
  }

  // 单价只认开发者定价：没有美元按次价 = 不开放按次调用（无全局兜底）。
  const price = await getPerCallPriceForPay(chain, agentId)
  if (!price.ok) {
    // stale / error 不新增对外 code（保持既有契约），仅日志区分原因
    if (price.reason !== 'missing') {
      log.warn(
        `quoteActora402: per-call price ${price.reason} (agent=${agentId} chain=${chain})`,
      )
    }
    return {
      ok: false,
      code: 'PER_CALL_PRICE_NOT_CONFIGURED',
      message: `Agent #${agentId} 未设置按次价（需开发者按 USDC 定价）`,
    }
  }
  const priceUsdCents = price.cents

  let usdc: { address: string; decimals: number }
  try {
    usdc = usdcFor(chain)
  } catch {
    return { ok: false, code: 'USDC_NOT_CONFIGURED', message: `链 ${chain} 未配置 USDC 结算资产` }
  }

  const payee = await agentPayeePort().payee(agentId, chain)
  if (!payee) {
    return {
      ok: false,
      code: 'PAYOUT_NOT_CONFIGURED',
      message: `Agent #${agentId} 未配置收款地址（payout_address）`,
    }
  }

  return {
    ok: true,
    quote: {
      agentId,
      chain,
      chainId: CHAINS[chain].chainId,
      payTo: payee.payTo,
      asset: usdc.address,
      decimals: usdc.decimals,
      amount: usdCentsToTokenUnits(priceUsdCents, usdc.decimals),
      priceUsdCents,
      priceVersion: price.priceVersion,
    },
  }
}

/** 组装 402 挑战（`resource.url` 由调用方给出，指向 MCP 入口）。 */
export function actora402Challenge(quote: Actora402Quote, resourceUrl: string): Actora402Challenge {
  return {
    x402Version: 2,
    resource: { url: resourceUrl },
    accepts: [
      {
        scheme: 'exact',
        network: `eip155:${quote.chainId}`,
        amount: quote.amount.toString(),
        asset: quote.asset,
        payTo: quote.payTo,
        maxTimeoutSeconds: 300,
      },
    ],
  }
}

export type Actora402SettleResult =
  | { ok: true; payer: string; amount: bigint; refId: string }
  | { ok: false; code: Actora402ErrorCode; message: string }

/** EVM 交易哈希（32 字节）。 */
const TX_HASH_RE = /^0x[0-9a-fA-F]{64}$/

// P3-2a 纯逻辑下沉：paymentTxFromHeaders（含 @keelcodes/payments#decodeHeader
// 依赖）已迁至 shared/x402-headers.ts，本文件 re-export，本域调用方无需改动。
export { paymentTxFromHeaders } from '../shared/x402-headers'

/**
 * 校验付款凭据并登记本次调用。
 *
 * 顺序：交易哈希格式 → 回执未消费（x402_payments）→ 链上 Transfer 校验 →
 * `a2a_pay_log` 幂等写入（真正的一次性闸门）→ 落 x402_payments 回执。
 */
export async function settleActora402(
  txHash: string,
  quote: Actora402Quote,
): Promise<Actora402SettleResult> {
  const tx = txHash.trim()
  if (!TX_HASH_RE.test(tx)) {
    return { ok: false, code: 'PAYMENT_INVALID', message: 'payment_tx must be a 32-byte transaction hash' }
  }
  const normalized = tx.toLowerCase()

  // 订阅 / 此前的调用已消费过这笔交易 → 拒绝重放。
  const spent = await actoraPaymentStore.isCreditRecorded(normalized).catch(() => false)
  if (spent) {
    return { ok: false, code: 'PAYMENT_TX_USED', message: 'This payment transaction was already used' }
  }

  const paid = await readErc20PaymentTo(tx, quote.chain, quote.asset, quote.payTo, quote.amount)
  if (!paid) {
    return {
      ok: false,
      code: 'PAYMENT_INVALID',
      message: `No USDC transfer of at least ${quote.amount.toString()} to ${quote.payTo} found in this transaction`,
    }
  }

  const refId = `x402:${normalized}`
  const inserted = await getPool().query(
    `INSERT INTO a2a_pay_log
       (payer, agent_id, amount_wei, ref_id, rail, token, price_usd_cents, chain, tx_hash)
     VALUES ($1, $2, $3, $4, 'x402', $5, $6, $7, $8)
     ON CONFLICT (payer, agent_id, ref_id) DO NOTHING`,
    [paid.payer, quote.agentId, paid.amount.toString(), refId, quote.asset, quote.priceUsdCents, quote.chain, normalized],
  )
  if ((inserted.rowCount ?? 0) === 0) {
    return { ok: false, code: 'PAYMENT_TX_USED', message: 'This payment transaction was already used' }
  }

  await actoraPaymentStore
    .credit({
      reference: normalized,
      payer: paid.payer,
      amountWei: paid.amount.toString(),
      asset: quote.asset,
      chainId: quote.chainId,
    })
    .catch((err) => log.warn(`settleActora402: credit failed (tx=${normalized}): ${(err as Error).message}`))

  log.info(
    `x402 pay-per-call settled: agent=${quote.agentId} chain=${quote.chain} payer=${paid.payer} ` +
      `amount=${paid.amount.toString()} USDC ($${(quote.priceUsdCents / 100).toFixed(2)}, tx=${normalized})`,
  )
  return { ok: true, payer: paid.payer, amount: paid.amount, refId }
}
