// ---------------------------------------------------------------------------
// Actora Gateway — x402 容量巡检（Keel 次数包余量 / settler 水位）
// ---------------------------------------------------------------------------
// 两类容量告警必须「先于故障」到达：
//   · Keel 次数包余量：`GET {payments}/x402/settle-packs/balance?limit=200`
//     返回 `{ callsRemaining }`。余量不足则下一次 settle 会 402/失败。
//   · settler 水位：优先读可配置状态接口 `X402_SETTLER_STATUS_URL`；未配置时
//     若设置了 `X402_SETTLER_ADDRESS`，直接读该地址的原生币余额兜底
//     （settler 发结算交易需要 gas）。两者都未配置则跳过。
//
// 只由 0 号实例执行（cluster ×2 会重复告警）；dedupe 在 x402-alerts 内。
// ---------------------------------------------------------------------------

import { config } from '../config'
import { isEvmAddress } from '../lib/address'
import { isSettlementChain } from '../lib/stablecoins'
import { isPrimaryInstance } from '../lib/instance'
import { chainDataReader } from './chain-data-reader'
import { sendX402Alert } from './x402-alerts'

let timer: ReturnType<typeof setInterval> | null = null

interface PackBalance {
  callsRemaining: number
}

function paymentsEndpoint(path: string): string {
  return `${config.keelX402PaymentsUrl.replace(/\/+$/, '')}${path}`
}

/** 读取 Keel 次数包余量；未配置 key 时返回 null（不告警）。 */
export async function fetchKeelPackBalance(): Promise<PackBalance | null> {
  if (!config.keelX402PaymentsKey) return null
  const res = await fetch(paymentsEndpoint('/x402/settle-packs/balance?limit=200'), {
    headers: { Authorization: `Bearer ${config.keelX402PaymentsKey}` },
    signal: AbortSignal.timeout(10_000),
  })
  if (!res.ok) {
    throw new Error(`settle-packs/balance HTTP ${res.status}`)
  }
  const body = (await res.json()) as { callsRemaining?: unknown }
  const n = Number(body.callsRemaining)
  return { callsRemaining: Number.isFinite(n) ? n : 0 }
}

/**
 * 读取 settler 水位（wei）。
 * 兼容 `{ balanceWei }`、`{ balance }`、`{ settler: { balanceWei } }` 三种返回。
 */
export async function fetchSettlerBalanceWei(): Promise<bigint | null> {
  const url = config.x402SettlerStatusUrl
  if (!url) return null
  const res = await fetch(url, { signal: AbortSignal.timeout(10_000) })
  if (!res.ok) {
    throw new Error(`settler status HTTP ${res.status}`)
  }
  const body = (await res.json()) as Record<string, unknown>
  const nested = body.settler as Record<string, unknown> | undefined
  const raw = body.balanceWei ?? body.balance ?? nested?.balanceWei ?? nested?.balance
  if (raw === undefined || raw === null) return null
  try {
    return BigInt(String(raw))
  } catch {
    return null
  }
}

/** 无状态接口时的兜底：读 settler 地址原生币余额；未配置返回 null。 */
export async function fetchSettlerChainBalanceWei(): Promise<bigint | null> {
  const address = config.x402SettlerAddress.trim()
  const chain = config.x402SettlerChain.trim()
  if (!isEvmAddress(address) || !isSettlementChain(chain)) return null
  return chainDataReader.getNativeBalance(chain, address.toLowerCase())
}

/** 是否具备任意一种 settler 水位数据源。 */
function hasSettlerSource(): boolean {
  if (config.x402SettlerStatusUrl) return true
  return (
    isEvmAddress(config.x402SettlerAddress.trim()) &&
    isSettlementChain(config.x402SettlerChain.trim())
  )
}

/** 跑一轮巡检；独立失败，互不影响。 */
export async function runX402CapacityCheck(): Promise<void> {
  try {
    const pack = await fetchKeelPackBalance()
    if (pack && pack.callsRemaining < config.x402PackMinCalls) {
      await sendX402Alert(
        'x402.pack_low',
        { callsRemaining: pack.callsRemaining, threshold: config.x402PackMinCalls },
        'pack_low',
      )
    }
  } catch (err) {
    await sendX402Alert(
      'x402.pack_low',
      { error: (err as Error).message, reason: 'balance_query_failed' },
      'pack_query_failed',
    )
  }

  if (!hasSettlerSource()) return
  const useStatusUrl = Boolean(config.x402SettlerStatusUrl)
  try {
    const balance = useStatusUrl ? await fetchSettlerBalanceWei() : await fetchSettlerChainBalanceWei()
    if (balance !== null) {
      const min = BigInt(config.x402SettlerMinBalanceWei || '0')
      if (balance < min) {
        await sendX402Alert(
          'x402.settler_low',
          { balanceWei: balance.toString(), thresholdWei: min.toString() },
          'settler_low',
        )
      }
    }
  } catch (err) {
    await sendX402Alert(
      'x402.settler_low',
      {
        error: (err as Error).message,
        reason: useStatusUrl ? 'status_query_failed' : 'chain_balance_query_failed',
      },
      'settler_query_failed',
    )
  }
}

/** 启动巡检；非 0 号实例 / 间隔 <= 0 / 未开启 Keel x402 时跳过。 */
export function startX402CapacityMonitor(): ReturnType<typeof setInterval> | null {
  if (!config.keelX402Enabled) {
    console.log('[x402-monitor] disabled (KEEL_X402_ENABLED != true)')
    return null
  }
  if (!isPrimaryInstance()) {
    console.log('[x402-monitor] skipped on this worker')
    return null
  }
  const interval = config.x402MonitorIntervalMs
  if (!Number.isFinite(interval) || interval <= 0) {
    console.log('[x402-monitor] disabled (X402_MONITOR_INTERVAL_MS <= 0)')
    return null
  }
  if (timer) return timer

  void runX402CapacityCheck()
  timer = setInterval(() => void runX402CapacityCheck(), interval)
  timer.unref?.()
  const settlerSource = config.x402SettlerStatusUrl
    ? 'status-url'
    : hasSettlerSource()
      ? 'chain-balance'
      : 'off'
  console.log(
    `[x402-monitor] started (interval=${interval}ms, packMin=${config.x402PackMinCalls}` +
      `, settler=${settlerSource})`,
  )
  return timer
}

export function stopX402CapacityMonitor(): void {
  if (timer) clearInterval(timer)
  timer = null
}
