// ---------------------------------------------------------------------------
// Actora Gateway — Keel chain-rpc quota monitor
// ---------------------------------------------------------------------------
// Polls `GET /v1/wallet/chain/status` (same wallet key as chain-rpc) and logs a
// compact per-chain summary. This is the endpoint that exposes the per-upstream
// RPM caps behind `RPM_EXHAUSTED` (e.g. base-publicnode 60/min), so a warning
// here is the earliest signal before user-facing RPC calls start failing.
//
// Interval: KEEL_STATUS_POLL_INTERVAL_SEC (default 300s, <=0 disables).
// Only the primary pm2 instance polls; the last snapshot is exposed via /health.
// ---------------------------------------------------------------------------

import { config } from '../config'
import { isPrimaryInstance } from '../lib/instance'
import { rpcUrlFor } from './chain-config'

interface KeelEndpoint {
  key: string
  status: string
  cooldown: string
  upstream429: number
  upstreamErr: number
  rpm: { used: number; cap: number; resetInMs: number }
  rpmExhausted: number
  lastError: string | null
}

interface KeelChainStatus {
  chainId: number
  total: number
  active: number
  rpmExhausted: number
  coolingDown: number
  getLogsRejected: number
  endpoints: KeelEndpoint[]
}

export interface KeelChainSummary {
  chainId: number
  active: number
  total: number
  rpmExhausted: number
  coolingDown: number
  getLogsRejected: number
  /** 使用率最高的上游；cap=0 视为无限制。 */
  peak: { key: string; used: number; cap: number; pct: number } | null
}

// 用 type 而非 interface：需要整体塞进 /health 的 Record<string, unknown>。
export type KeelStatusSnapshot = {
  fetchedAt: string
  ok: boolean
  error?: string
  chains?: Record<string, KeelChainSummary>
}

let timer: NodeJS.Timeout | null = null
let snapshot: KeelStatusSnapshot | null = null
/** 累计计数器（rpmExhausted / getLogsRejected）的上一轮值 —— 只在「新增」时告警。 */
const lastCounters = new Map<string, { rpmExhausted: number; getLogsRejected: number }>()

/** 只关注我们实际使用的链；status 还会返回 oxa/solana/polygon 等无关链。 */
const MONITORED_CHAINS = new Set(['sepolia', 'bsc', 'ethereum', 'base'])

export function getKeelStatusSnapshot(): KeelStatusSnapshot | null {
  return snapshot
}

/** Keel status 端点（由 CHAIN_RPC_URL 推导；非 Keel 入口返回 null）。 */
function statusUrl(): string | null {
  const base = rpcUrlFor('bsc')
  if (!base.includes('/wallet/chain/rpc/')) return null
  return base.replace(/\/wallet\/chain\/rpc\/[^/]+$/, '/wallet/chain/status')
}

function walletKey(): string {
  return (
    config.chainRpcKey ||
    config.chainRpcKeyBsc ||
    config.chainRpcKeyEthereum ||
    config.chainRpcKeyBase ||
    config.chainRpcKeySepolia ||
    ''
  )
}

function summarize(chain: KeelChainStatus): KeelChainSummary {
  let peak: KeelChainSummary['peak'] = null
  for (const ep of chain.endpoints ?? []) {
    const cap = ep.rpm?.cap ?? 0
    if (cap <= 0) continue
    const used = ep.rpm?.used ?? 0
    const pct = used / cap
    if (!peak || pct > peak.pct) peak = { key: ep.key, used, cap, pct }
  }
  return {
    chainId: chain.chainId,
    active: chain.active,
    total: chain.total,
    rpmExhausted: chain.rpmExhausted,
    coolingDown: chain.coolingDown,
    getLogsRejected: chain.getLogsRejected,
    peak,
  }
}

async function poll(url: string, key: string): Promise<void> {
  try {
    const controller = new AbortController()
    const timerId = setTimeout(() => controller.abort(), 15_000)
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${key}` },
      signal: controller.signal,
    })
    clearTimeout(timerId)
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const body = (await res.json()) as { data?: { chains?: Record<string, KeelChainStatus> } }
    const chains: Record<string, KeelChainSummary> = {}
    for (const [name, chain] of Object.entries(body.data?.chains ?? {})) {
      if (!MONITORED_CHAINS.has(name)) continue
      const summary = summarize(chain)
      chains[name] = summary
      const peak = summary.peak
        ? `${summary.peak.key} ${summary.peak.used}/${summary.peak.cap} (${Math.round(summary.peak.pct * 100)}%)`
        : 'n/a'
      const line =
        `[keel-status] ${name} active=${summary.active}/${summary.total} ` +
        `rpmExhausted=${summary.rpmExhausted} cooling=${summary.coolingDown} ` +
        `getLogsRejected=${summary.getLogsRejected} peak=${peak}`
      const prev = lastCounters.get(name)
      const newExhausted = prev ? Math.max(0, summary.rpmExhausted - prev.rpmExhausted) : 0
      const newRejected = prev ? Math.max(0, summary.getLogsRejected - prev.getLogsRejected) : 0
      lastCounters.set(name, {
        rpmExhausted: summary.rpmExhausted,
        getLogsRejected: summary.getLogsRejected,
      })
      if (newExhausted > 0 || newRejected > 0 || summary.active === 0 || (summary.peak?.pct ?? 0) >= 0.9) {
        console.warn(`${line} newExhausted=${newExhausted} newRejected=${newRejected}`)
      } else {
        console.log(line)
      }
    }
    snapshot = { fetchedAt: new Date().toISOString(), ok: true, chains }
  } catch (err) {
    const message = (err as Error).message
    snapshot = { fetchedAt: new Date().toISOString(), ok: false, error: message }
    console.warn(`[keel-status] fetch failed: ${message}`)
  }
}

export function startKeelStatusMonitor(): NodeJS.Timeout | null {
  if (!isPrimaryInstance()) return null

  const raw = process.env.KEEL_STATUS_POLL_INTERVAL_SEC
  const sec = raw === undefined || raw === '' ? 300 : Number(raw)
  if (!Number.isFinite(sec) || sec <= 0) {
    console.log('[keel-status] disabled (KEEL_STATUS_POLL_INTERVAL_SEC <= 0)')
    return null
  }

  const url = statusUrl()
  if (!url) {
    console.log('[keel-status] CHAIN_RPC_URL is not Keel chain-rpc; monitor disabled')
    return null
  }
  const key = walletKey()
  if (!key) {
    console.log('[keel-status] no CHAIN_RPC_KEY* configured; monitor disabled')
    return null
  }
  if (timer) return timer

  void poll(url, key)
  timer = setInterval(() => void poll(url, key), sec * 1000)
  timer.unref?.()
  console.log(`[keel-status] started (interval=${sec}s)`)
  return timer
}
