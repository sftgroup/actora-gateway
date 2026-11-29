// ---------------------------------------------------------------------------
// Actora Gateway — 订单专属地址可观测指标（D10）
// ---------------------------------------------------------------------------
// 进程内快照 + 少量聚合查询，供 `GET /api/v1/admin/deposits/metrics` 与日志告警用。
// 归集两项指标按台账口径计算（D7）：pending = expected_units - swept_units。
//
// 阈值见 docs/DEPOSIT_ADDRESS_DESIGN.md §11：
//   · 扫链滞后 > 120s
//   · unmatched 待处理持续 > 1h
//   · 建址失败 5 分钟内 > 3 次
//   · 错链入账任意一条
//   · 已收未归集金额 > $500
//   · 已核销订单未归集时长 > 24h
// ---------------------------------------------------------------------------

import { getPool } from '../lib/db'

/** 扫链滞后阈值（秒）。 */
export const SCAN_LAG_ALERT_SECONDS = 120
/** 建址失败告警窗口与条数。 */
const WALLET_FAILURE_WINDOW_MS = 5 * 60_000
const WALLET_FAILURE_ALERT_COUNT = 3
/** unmatched 待处理持续时长阈值（毫秒）。 */
const UNMATCHED_ALERT_AGE_MS = 60 * 60_000
/** 已收未归集金额阈值（美元）。 */
export const SWEEP_PENDING_ALERT_USD = 500
/** 已核销订单未归集时长阈值（小时）。 */
export const PAID_NOT_SWEPT_ALERT_HOURS = 24

const lastScanByChain = new Map<string, Date>()
let walletFailureTimestamps: number[] = []

/** 每轮扫链成功后记录各链时间戳（进程内，重启归零）。 */
export function noteScanSuccess(chains: string[], at: Date = new Date()): void {
  for (const chain of chains) lastScanByChain.set(chain, at)
}

/** 建址失败计数（Provider 异常 / 非法地址 / 地址复用）。 */
export function noteWalletCreateFailure(at: number = Date.now()): void {
  walletFailureTimestamps.push(at)
  const cutoff = at - WALLET_FAILURE_WINDOW_MS
  walletFailureTimestamps = walletFailureTimestamps.filter((ts) => ts >= cutoff)
}

/** 测试用：清空进程内计数。 */
export function resetDepositMetrics(): void {
  lastScanByChain.clear()
  walletFailureTimestamps = []
}

export interface DepositMetrics {
  /** 各链距上次成功扫链的秒数；尚未扫过为 null。 */
  chains: Record<string, number | null>
  scanLagSeconds: number | null
  /** 待处理异常入账数（按原因）。 */
  unmatchedOpen: Record<string, number>
  unmatchedOpenTotal: number
  /** 最近一次建址失败计数（5 分钟窗口）。 */
  walletCreateFailures5m: number
  /** 已收未归集金额（美元）；DB 查询失败为 null。 */
  sweepPendingUsd: number | null
  /** 已核销未归集订单的最长等待时长（小时，无待归集为 0）；查询失败为 null。 */
  paidNotSweptHours: number | null
  /** 已触发的告警（空数组 = 正常）。 */
  alerts: string[]
}

interface SweepMetricRow {
  intent_id?: string
  swept_units?: string | null
  expected_units?: string | null
  price_usd_cents?: string | null
  paid_at?: Date | string | null
}

interface SweepMetrics {
  pendingUsd: number
  maxHours: number
}

/**
 * 按台账口径计算归集指标：
 *   pending_units = max(expected_units - swept_units, 0)
 *   pending_usd   = priceUsdCents × pending_units / expected_units
 * 未归集时长取待归集订单 paid_at 的最大间隔。
 */
async function loadSweepMetrics(now: Date): Promise<SweepMetrics | null> {
  try {
    const { rows } = await getPool().query(
      `SELECT da.intent_id,
              da.swept_units::text AS swept_units,
              pi.expected_units::text AS expected_units,
              pi.metadata->>'priceUsdCents' AS price_usd_cents,
              pi.paid_at
         FROM deposit_addresses da
         JOIN payment_intents pi ON pi.intent_id = da.intent_id
        WHERE pi.status = 'paid'
          AND pi.purpose IN ('pack', 'plan')`,
    )
    let pendingUsd = 0
    let maxHours = 0
    for (const row of rows as SweepMetricRow[]) {
      if (!row?.intent_id) continue
      const expected = Number(row.expected_units ?? 0)
      const swept = Number(row.swept_units ?? 0)
      const pendingUnits = Math.max(0, expected - swept)
      if (!(pendingUnits > 0)) continue

      const priceCents = Number(row.price_usd_cents ?? 0)
      if (Number.isFinite(priceCents) && priceCents > 0 && expected > 0) {
        pendingUsd += (priceCents / 100) * (pendingUnits / expected)
      }
      if (row.paid_at) {
        const paidMs = new Date(row.paid_at).getTime()
        if (Number.isFinite(paidMs)) {
          maxHours = Math.max(maxHours, Math.max(0, (now.getTime() - paidMs) / 3_600_000))
        }
      }
    }
    return {
      pendingUsd: Math.round(pendingUsd * 100) / 100,
      maxHours: Math.round(maxHours * 10) / 10,
    }
  } catch {
    return null
  }
}

/** 汇总指标；不抛错（DB 异常时仍返回进程内部分）。 */
export async function getDepositMetrics(now: Date = new Date()): Promise<DepositMetrics> {
  const chains: Record<string, number | null> = {}
  let scanLagSeconds: number | null = null
  for (const [chain, at] of lastScanByChain) {
    const lag = Math.max(0, Math.round((now.getTime() - at.getTime()) / 1000))
    chains[chain] = lag
    scanLagSeconds = scanLagSeconds === null ? lag : Math.max(scanLagSeconds, lag)
  }

  let unmatchedOpen: Record<string, number> = {}
  let oldestOpenAgeMs = 0
  try {
    const { rows } = await getPool().query(
      `SELECT reason, COUNT(*)::int AS n, MIN(created_at) AS oldest
         FROM unmatched_deposits
        WHERE status = 'open'
        GROUP BY reason`,
    )
    for (const row of rows) {
      unmatchedOpen[String(row.reason)] = Number(row.n)
      if (row.oldest) {
        oldestOpenAgeMs = Math.max(oldestOpenAgeMs, now.getTime() - new Date(row.oldest).getTime())
      }
    }
  } catch {
    unmatchedOpen = {}
  }

  const unmatchedOpenTotal = Object.values(unmatchedOpen).reduce((sum, n) => sum + n, 0)
  const cutoff = now.getTime() - WALLET_FAILURE_WINDOW_MS
  const walletCreateFailures5m = walletFailureTimestamps.filter((ts) => ts >= cutoff).length
  const sweep = await loadSweepMetrics(now)

  const alerts: string[] = []
  if (scanLagSeconds !== null && scanLagSeconds > SCAN_LAG_ALERT_SECONDS) {
    alerts.push(`deposit_scan_lag_seconds=${scanLagSeconds} > ${SCAN_LAG_ALERT_SECONDS}`)
  }
  if (unmatchedOpenTotal > 0 && oldestOpenAgeMs > UNMATCHED_ALERT_AGE_MS) {
    alerts.push(`deposit_unmatched_open=${unmatchedOpenTotal} older than 1h`)
  }
  if ((unmatchedOpen.wrong_chain ?? 0) > 0) {
    alerts.push(`deposit_wrong_chain=${unmatchedOpen.wrong_chain}`)
  }
  if (walletCreateFailures5m > WALLET_FAILURE_ALERT_COUNT) {
    alerts.push(`keel_wallet_create_fail=${walletCreateFailures5m} in 5m`)
  }
  if (sweep && sweep.pendingUsd > SWEEP_PENDING_ALERT_USD) {
    alerts.push(`deposit_sweep_pending_usd=${sweep.pendingUsd} > ${SWEEP_PENDING_ALERT_USD}`)
  }
  if (sweep && sweep.maxHours > PAID_NOT_SWEPT_ALERT_HOURS) {
    alerts.push(`paid_not_swept_hours=${sweep.maxHours} > ${PAID_NOT_SWEPT_ALERT_HOURS}`)
  }

  return {
    chains,
    scanLagSeconds,
    unmatchedOpen,
    unmatchedOpenTotal,
    walletCreateFailures5m,
    sweepPendingUsd: sweep ? sweep.pendingUsd : null,
    paidNotSweptHours: sweep ? sweep.maxHours : null,
    alerts,
  }
}
