// ---------------------------------------------------------------------------
// Actora Gateway — 入金指标巡检 → 统一告警通道
// ---------------------------------------------------------------------------
// `deposit-metrics.ts` 只计算 `alerts[]`（供 admin 接口读取），不会主动推送。
// 这里定时取一次指标，把每条命中项送进统一告警出口（飞书 / Webhook）。
// 仅 0 号实例执行，避免 cluster 重复告警；去重窗口默认 30 分钟。
// ---------------------------------------------------------------------------

import { config } from '../config'
import { isPrimaryInstance } from '../lib/instance'
import { getDepositMetrics } from './deposit-metrics'
import { sendAlert } from './alert-channel'

let timer: ReturnType<typeof setInterval> | null = null

/** `deposit_scan_lag_seconds=125 > 120` → `deposit_scan_lag_seconds`（数值变化不重复告警）。 */
function alertCode(alert: string): string {
  return alert.split('=')[0]?.split(' ')[0] || alert
}

/** 跑一轮巡检；指标计算不会抛错，这里仍兜底。 */
export async function runDepositAlertCheck(): Promise<void> {
  const metrics = await getDepositMetrics().catch((err) => {
    void sendAlert(
      'platform.deposit_metrics_failed',
      { error: (err as Error).message },
      { dedupeKey: 'deposit_metrics_failed', dedupeMs: config.depositAlertDedupeMs },
    )
    return null
  })
  if (!metrics) return

  for (const alert of metrics.alerts) {
    await sendAlert(
      'platform.deposit_alert',
      {
        alert,
        scanLagSeconds: metrics.scanLagSeconds,
        unmatchedOpen: metrics.unmatchedOpen,
        walletCreateFailures5m: metrics.walletCreateFailures5m,
      },
      {
        dedupeKey: `deposit:${alertCode(alert)}`,
        dedupeMs: config.depositAlertDedupeMs,
      },
    )
  }
}

/** 启动巡检；非 0 号实例 / 间隔 <= 0 时跳过。 */
export function startDepositAlertMonitor(): ReturnType<typeof setInterval> | null {
  if (!isPrimaryInstance()) {
    console.log('[deposit-alert] skipped on this worker')
    return null
  }
  const interval = config.depositAlertIntervalMs
  if (!Number.isFinite(interval) || interval <= 0) {
    console.log('[deposit-alert] disabled (DEPOSIT_ALERT_INTERVAL_MS <= 0)')
    return null
  }
  if (timer) return timer

  void runDepositAlertCheck()
  timer = setInterval(() => void runDepositAlertCheck(), interval)
  timer.unref?.()
  console.log(`[deposit-alert] started (interval=${interval}ms)`)
  return timer
}

export function stopDepositAlertMonitor(): void {
  if (timer) clearInterval(timer)
  timer = null
}
