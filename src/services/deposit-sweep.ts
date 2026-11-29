// ---------------------------------------------------------------------------
// Actora Gateway — 收款地址归集（D7）
// ---------------------------------------------------------------------------
// 规则见 docs/DEPOSIT_ADDRESS_DESIGN.md §8.1：地址余额达阈值后转平台金库。
//   · 候选：已核销（paid）且 1h 内未归集的订单地址；
//   · 余额：直接读链上 ERC-20 balanceOf（不依赖 Keel 流水口径）；
//   · 转账：`wallet.send({ tokenAddress, reference })`，reference 幂等；
//   · 失败：单轮重试 3 次，最终失败按 gas / 其他原因告警；
//   · 台账：`swept_units += balance`、`swept_at`、`sweep_tx`。
//
// gas 方案仍待 Keel 确认：若 Keel 不能代付 ERC-20 gas，send 会失败并触发
// `platform.deposit_sweep_gas_low`，此时需要金库先向地址打 gas；本 worker
// 不做自动打 gas（避免在未确认口径前动用金库资金）。
// ---------------------------------------------------------------------------

import { config } from '../config'
import { getPool } from '../lib/db'
import { isPrimaryInstance } from '../lib/instance'
import { isEvmAddress } from '../lib/address'
import { isSettlementChain, type SettlementChain } from '../lib/stablecoins'
import { log, chainDataReader } from './chain-data-reader'
import { getKeelWalletClient } from './keel-deposit-provider'
import type { KeelWalletClient } from './keel-wallet'
import { sendAlert } from './alert-channel'
import { usdCentsToTokenUnits } from '../platform/lib/money'

export interface SweepCandidate {
  intentId: string
  walletId: string
  chain: SettlementChain
  /** 归集的 ERC-20 合约地址（小写）。 */
  tokenAddress: string
  /** 当前余额（原子单位）。 */
  units: bigint
}

export interface DepositSweepDeps {
  /** 最小归集额（原子单位）；低于此值留待下轮。 */
  minUnits: bigint
  listSweepable(): Promise<SweepCandidate[]>
  treasury(chain: SettlementChain): string
  send: KeelWalletClient['send']
  markSwept(intentId: string, units: bigint, txHash: string): Promise<void>
  /** 单笔最多尝试次数（默认 1，生产传 3）。 */
  attempts?: number
  /** 重试间隔基数（毫秒，默认 0；测试可保持 0）。 */
  retryDelayMs?: number
  /** 最终失败回调（用于告警）；attempts 为已尝试次数。 */
  onFailure?: (candidate: SweepCandidate, error: unknown, attempts: number) => void
}

export interface DepositSweepResult {
  swept: number
  skipped: number
  failed: number
}

function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve()
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** 跑一轮归集；`reference` 由 `intentId + 金额` 派生，重试不会重复转出同一笔余额。 */
export async function runDepositSweepTick(deps: DepositSweepDeps): Promise<DepositSweepResult> {
  const result: DepositSweepResult = { swept: 0, skipped: 0, failed: 0 }
  const candidates = await deps.listSweepable()
  const attempts = Math.max(1, Math.min(5, Math.trunc(deps.attempts ?? 1)))
  const retryDelayMs = Math.max(0, deps.retryDelayMs ?? 0)

  for (const candidate of candidates) {
    if (candidate.units < deps.minUnits || candidate.units <= 0n) {
      result.skipped += 1
      continue
    }
    const to = deps.treasury(candidate.chain)
    if (!to) {
      result.skipped += 1
      continue
    }

    let lastError: unknown = null
    let done = false
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      try {
        const sent = await deps.send({
          walletId: candidate.walletId,
          to,
          amount: candidate.units.toString(),
          chain: candidate.chain,
          tokenAddress: candidate.tokenAddress,
          reference: `sweep:${candidate.intentId}:${candidate.units.toString()}`,
        })
        await deps.markSwept(candidate.intentId, candidate.units, sent.txHash)
        done = true
        break
      } catch (err) {
        lastError = err
        if (attempt < attempts) await sleep(retryDelayMs * attempt)
      }
    }

    if (done) {
      result.swept += 1
    } else {
      result.failed += 1
      deps.onFailure?.(candidate, lastError, attempts)
    }
  }

  return result
}

// ---------------------------------------------------------------------------
// 生产装配：DB 候选 / 链上余额 / Keel 转账 / 台账
// ---------------------------------------------------------------------------

interface SweepRow {
  intent_id: string
  wallet_id: string
  chain: string
  address: string
  asset_decimals: number
  token_address: string | null
}

/** 金库地址：按链覆盖优先，缺省用通用地址；非法地址返回空（跳过）。 */
export function depositSweepTreasury(chain: SettlementChain): string {
  const perChain: Record<SettlementChain, string> = {
    bsc: config.depositSweepTreasuryBsc,
    ethereum: config.depositSweepTreasuryEthereum,
    base: config.depositSweepTreasuryBase,
  }
  const raw = perChain[chain] || config.depositSweepTreasuryAddress
  return isEvmAddress(raw) ? raw.toLowerCase() : ''
}

function hasTreasuryConfigured(): boolean {
  return (
    isEvmAddress(config.depositSweepTreasuryAddress) ||
    isEvmAddress(config.depositSweepTreasuryBsc) ||
    isEvmAddress(config.depositSweepTreasuryEthereum) ||
    isEvmAddress(config.depositSweepTreasuryBase)
  )
}

/** 读已核销、1h 内未归集且当前余额达到阈值的地址。 */
export async function listSweepableDeposits(): Promise<SweepCandidate[]> {
  const { rows } = await getPool().query(
    `SELECT da.intent_id, da.wallet_id, da.chain, da.address,
            pi.asset_decimals, pi.metadata->>'assetAddress' AS token_address
       FROM deposit_addresses da
       JOIN payment_intents pi ON pi.intent_id = da.intent_id
      WHERE pi.status = 'paid'
        AND pi.purpose IN ('pack', 'plan')
        AND (da.swept_at IS NULL OR da.swept_at < NOW() - INTERVAL '1 hour')
      ORDER BY da.created_at
      LIMIT 200`,
  )

  const minCents = Math.max(1, Math.round(config.depositSweepMinUnitsUsd * 100))
  const candidates: SweepCandidate[] = []
  for (const raw of rows as SweepRow[]) {
    const chain = String(raw.chain)
    const address = String(raw.address ?? '').toLowerCase()
    const tokenAddress = String(raw.token_address ?? '').toLowerCase()
    if (!isSettlementChain(chain) || !isEvmAddress(address) || !isEvmAddress(tokenAddress)) {
      continue
    }
    let units: bigint
    try {
      units = await chainDataReader.getErc20Balance(chain, tokenAddress, address)
    } catch (err) {
      log.warn(`[deposit-sweep] balance read failed (intent=${raw.intent_id}): ${(err as Error).message}`)
      continue
    }
    const minUnits = usdCentsToTokenUnits(minCents, Number(raw.asset_decimals))
    if (units < minUnits) continue
    candidates.push({
      intentId: String(raw.intent_id),
      walletId: String(raw.wallet_id),
      chain,
      tokenAddress,
      units,
    })
  }
  return candidates
}

/** 归集台账；累加 `swept_units`，保留最近一次 `sweep_tx`。 */
export async function markDepositSwept(intentId: string, units: bigint, txHash: string): Promise<void> {
  await getPool().query(
    `UPDATE deposit_addresses
        SET swept_units = swept_units + $2::numeric,
            swept_at = NOW(),
            sweep_tx = $3
      WHERE intent_id = $1`,
    [intentId, units.toString(), txHash],
  )
}

/** 跑一轮归集；开关关闭 / 无凭证 / 无金库时返回 null。 */
export async function runDepositSweepOnce(): Promise<DepositSweepResult | null> {
  if (!config.depositAddressesEnabled) return null
  const wallet = getKeelWalletClient()
  if (!wallet) return null
  if (!hasTreasuryConfigured()) return null

  const result = await runDepositSweepTick({
    minUnits: 0n,
    attempts: 3,
    retryDelayMs: 500,
    listSweepable: listSweepableDeposits,
    treasury: depositSweepTreasury,
    send: (params) => wallet.send(params),
    markSwept: markDepositSwept,
    onFailure: (candidate, err, attempts) => {
      const message = err instanceof Error ? err.message : String(err)
      const gasLow = /insufficient funds|gas required|gas too low|out of gas|gas price/i.test(message)
      const type = gasLow ? 'platform.deposit_sweep_gas_low' : 'platform.deposit_sweep_failed'
      void sendAlert(
        type,
        {
          intentId: candidate.intentId,
          chain: candidate.chain,
          units: candidate.units.toString(),
          attempts,
          error: message,
        },
        { dedupeKey: `${type}:${candidate.intentId}`, dedupeMs: 6 * 3_600_000 },
      )
    },
  })

  if (result.swept > 0 || result.failed > 0) {
    log.info(
      `[deposit-sweep] swept=${result.swept} skipped=${result.skipped} failed=${result.failed}`,
    )
  }
  return result
}

// ---------------------------------------------------------------------------
// 定时器（仅主实例；总开关关闭时不启动）
// ---------------------------------------------------------------------------

let timer: ReturnType<typeof setInterval> | null = null
let running = false

async function tick(): Promise<void> {
  if (running) return
  running = true
  try {
    await runDepositSweepOnce()
  } catch (err) {
    log.error(`[deposit-sweep] tick failed: ${(err as Error).message}`)
  } finally {
    running = false
  }
}

/** 启动归集；需总开关 + 主实例 + Keel 凭证 + 至少一个金库地址。 */
export function startDepositSweep(): ReturnType<typeof setInterval> | null {
  if (!config.depositAddressesEnabled) {
    log.info('[deposit-sweep] disabled (DEPOSIT_ADDRESSES_ENABLED != true)')
    return null
  }
  if (!isPrimaryInstance()) {
    log.info('[deposit-sweep] skipped on this worker (not primary instance)')
    return null
  }
  const interval = config.depositSweepIntervalMs
  if (!Number.isFinite(interval) || interval <= 0) {
    log.info('[deposit-sweep] disabled (DEPOSIT_SWEEP_INTERVAL_MS <= 0)')
    return null
  }
  if (!getKeelWalletClient()) {
    log.warn('[deposit-sweep] KEEL_WALLET_API_KEY missing; sweep not started')
    return null
  }
  if (!hasTreasuryConfigured()) {
    log.warn('[deposit-sweep] no treasury address configured; sweep not started')
    return null
  }
  if (timer) return timer

  void tick()
  timer = setInterval(() => void tick(), interval)
  timer.unref?.()
  log.info(`[deposit-sweep] started (interval=${interval}ms, minUsd=${config.depositSweepMinUnitsUsd})`)
  return timer
}

export function stopDepositSweep(): void {
  if (timer) clearInterval(timer)
  timer = null
}
