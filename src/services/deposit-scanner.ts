// ---------------------------------------------------------------------------
// Actora Gateway — 订单专属地址扫链 worker（D5 实装）
// ---------------------------------------------------------------------------
// 只扫「邮箱订单」：`deposit_addresses` 里有地址的 `payment_intents`。
// 钱包订单不建址、不进本 worker；x402 与开发者收款不受影响。
//
// 节奏：仍有有效期内订单时按 `DEPOSIT_SCAN_INTERVAL_MS`（默认 20s）；
// 只剩过期订单（宽限 24h 内等迟到到账）时降到 `DEPOSIT_SCAN_SLOW_INTERVAL_MS`
// （默认 5min），避免长时间空转拉 Keel 流水。
//
// 幂等：核销复用 `confirmPlanOrder` / `confirmPackOrder`（`paid_tx` 唯一 +
// 状态 CAS），异常入账由 `unmatched_deposits` 唯一键去重。
// ---------------------------------------------------------------------------

import { config } from '../config'
import { getPool } from '../lib/db'
import { isPrimaryInstance } from '../lib/instance'
import { isSettlementChain, type SettlementChain } from '../lib/stablecoins'
import { log } from './chain-data-reader'
import { isDepositAddressEnabled, recordUnmatchedDeposit, type UnmatchedDepositReason } from './deposit-addresses'
import { runDepositScanTick, type DepositScanDeps, type DepositScanResult } from './deposit-scan'
import { noteScanSuccess } from './deposit-metrics'
import type { ActiveDepositOrder } from './deposit-matcher'
import { getKeelWalletClient } from './keel-deposit-provider'
import type { KeelWalletClient, KeelWalletTransaction } from './keel-wallet'
import { confirmPlanOrder } from './plan-orders'
import { confirmPackOrder } from './pack-orders'
import { PlatformOrderError } from './platform-orders'

/** 单链一轮最多匹配的订单数（防单轮过重；过期订单由宽限窗口自然出清）。 */
const ACTIVE_ORDER_LIMIT = 500
/** 单链一轮最多拉取的流水条数。 */
const DEPOSIT_LIMIT = 100

let timer: NodeJS.Timeout | null = null
let running = false

/** 参与扫描的链：总开关 + 灰度链 + 结算链白名单三重过滤。 */
export function depositScanChains(): SettlementChain[] {
  if (!config.depositAddressesEnabled) return []
  return config.depositAddressChains
    .filter((chain): chain is SettlementChain => isSettlementChain(chain))
    .filter((chain) => isDepositAddressEnabled(chain))
}

export function depositConfirmations(): Record<SettlementChain, number> {
  return {
    bsc: config.depositConfirmationsBsc,
    ethereum: config.depositConfirmationsEthereum,
    base: config.depositConfirmationsBase,
  }
}

/**
 * 仍在等款的邮箱订单（含过期未出宽限窗口的，用于 late / underpaid 判定）。
 * 不过滤链：EVM 三链可能同址，扫 A 链时必须能看到 B 链的同址订单，
 * 才能把「付错链」判成 `wrong_chain` 而不是静默忽略；同链订单优先。
 */
async function listActiveOrders(chain: SettlementChain): Promise<ActiveDepositOrder[]> {
  const { rows } = await getPool().query(
    `SELECT d.intent_id, d.address, d.asset_symbol, p.purpose, p.chain,
            p.expected_units::text AS expected_units, p.expires_at,
            p.metadata->>'assetAddress' AS asset_address
       FROM deposit_addresses d
       JOIN payment_intents p ON p.intent_id = d.intent_id
      WHERE p.purpose IN ('plan', 'pack')
        AND p.status = 'created'
        AND p.expires_at > NOW() - make_interval(hours => $2)
      ORDER BY (d.chain = $1) DESC, d.created_at DESC
      LIMIT $3`,
    [chain, config.depositScanGraceHours, ACTIVE_ORDER_LIMIT],
  )

  return rows.map((row) => ({
    intentId: String(row.intent_id),
    purpose: row.purpose === 'plan' ? 'plan' : 'pack',
    chain: row.chain as SettlementChain,
    address: String(row.address).toLowerCase(),
    assetAddress: String(row.asset_address ?? '').toLowerCase(),
    assetSymbol: String(row.asset_symbol),
    expectedUnits: BigInt(String(row.expected_units)),
    expiresAt: new Date(row.expires_at),
  }))
}

/**
 * 核销被拒时的异常分类：
 * · 订单已过期（409 + expired）→ `late`；
 * · 该 tx 已被其他订单用掉 / 本单已被其他 tx 结算 / `paid_tx` 唯一冲突 → `duplicate`；
 * · 其余异常（RPC 超时等）返回 null，交给本轮 failed 计数下轮重试。
 */
function creditFailureReason(err: unknown): UnmatchedDepositReason | null {
  if (err instanceof PlatformOrderError) {
    if (err.status !== 409) return null
    return /expired/i.test(err.message) ? 'late' : 'duplicate'
  }
  if ((err as { code?: string } | null)?.code === '23505') return 'duplicate'
  return null
}

/**
 * 核销：走与手动 txHash 相同的入口，链上校验（收款方 = 订单地址、金额、链）
 * 一次都不少。被拒时按原因落 `unmatched_deposits` 并返回 `'unmatched'`；
 * 只有真正的 IO / 未知异常才抛出，由本轮 `failed` 计数下轮重试。
 */
async function creditDeposit(
  order: ActiveDepositOrder,
  deposit: KeelWalletTransaction,
): Promise<'credited' | 'unmatched'> {
  try {
    if (order.purpose === 'plan') {
      await confirmPlanOrder({ intentId: order.intentId, txHash: deposit.txHash, chain: order.chain })
    } else {
      await confirmPackOrder({ intentId: order.intentId, txHash: deposit.txHash, chain: order.chain })
    }
    return 'credited'
  } catch (err) {
    const reason = creditFailureReason(err)
    if (!reason) throw err
    await recordUnmatchedDeposit({
      chain: deposit.chain,
      txHash: deposit.txHash,
      logIndex: deposit.logIndex,
      fromAddress: deposit.from || null,
      toAddress: deposit.to,
      assetSymbol: order.assetSymbol,
      units: deposit.amount,
      intentId: order.intentId,
      reason,
      note: `scan:${reason === 'duplicate' ? 'duplicate' : 'credit-rejected'}`,
    })
    return 'unmatched'
  }
}

function buildDeps(chains: SettlementChain[], wallet: KeelWalletClient): DepositScanDeps {
  return {
    chains,
    confirmations: depositConfirmations(),
    listActiveOrders,
    listDeposits: (chain) => wallet.transactions({ chain, limit: DEPOSIT_LIMIT }),
    credit: creditDeposit,
  }
}

/** 跑一轮；未配置 Keel 凭证或开关关闭时直接返回 null。 */
export async function runDepositScanOnce(now: Date = new Date()): Promise<DepositScanResult | null> {
  const chains = depositScanChains()
  if (chains.length === 0) return null
  const wallet = getKeelWalletClient()
  if (!wallet) return null
  const result = await runDepositScanTick(buildDeps(chains, wallet), now)
  // 只要本轮没抛错就算扫链成功（含 0 笔流水的正常情况）。
  noteScanSuccess(chains, now)
  return result
}

function schedule(delayMs: number): void {
  timer = setTimeout(() => {
    void tick()
  }, delayMs)
  timer.unref?.()
}

async function tick(): Promise<void> {
  if (running) return
  running = true
  let nextDelay: number | null = config.depositScanIntervalMs
  try {
    const result = await runDepositScanOnce()
    if (!result) {
      nextDelay = null
      return
    }
    if (result.credited > 0 || result.unmatched > 0 || result.failed > 0) {
      log.info(
        `[deposit-scan] chains=${result.chains} credited=${result.credited} ` +
          `unmatched=${result.unmatched} pending=${result.pending} failed=${result.failed}`,
      )
    }
    if (result.waiting === 0) nextDelay = config.depositScanSlowIntervalMs
  } catch (err) {
    log.error(`[deposit-scan] tick failed: ${(err as Error).message}`)
  } finally {
    running = false
    if (nextDelay !== null) schedule(nextDelay)
  }
}

/** 启动扫链（仅主实例）；开关关闭或无凭证时静默跳过。 */
export function startDepositScanner(): void {
  if (timer) return
  if (!isPrimaryInstance()) {
    log.info('[deposit-scan] skipped on this worker (not primary instance)')
    return
  }
  if (depositScanChains().length === 0) {
    log.info('[deposit-scan] disabled (DEPOSIT_ADDRESSES_ENABLED / DEPOSIT_ADDRESS_CHAINS)')
    return
  }
  if (!getKeelWalletClient()) {
    log.warn('[deposit-scan] KEEL_WALLET_API_KEY missing; scanner not started')
    return
  }
  log.info(
    `[deposit-scan] started chains=${depositScanChains().join(',')} interval=${config.depositScanIntervalMs}ms`,
  )
  schedule(0)
}

export function stopDepositScanner(): void {
  if (timer) {
    clearTimeout(timer)
    timer = null
  }
}
