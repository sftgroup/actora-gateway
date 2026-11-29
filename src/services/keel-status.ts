// ---------------------------------------------------------------------------
// Actora Gateway — Keel chain-rpc quota monitor
// ---------------------------------------------------------------------------
// Polls `GET /v1/wallet/chain/status` (same wallet key as chain-rpc) and logs a
// compact per-chain summary. This is the endpoint that exposes the per-upstream
// RPM caps behind `RPM_EXHAUSTED` (e.g. base-publicnode 60/min), so a warning
// here is the earliest signal before user-facing RPC calls start failing.
//
// Interval: KEEL_STATUS_POLL_INTERVAL_SEC (default 300s, <=0 disables).
// The last snapshot is exposed via /health.
// ---------------------------------------------------------------------------

import { config } from '../config'
import { isPrimaryInstance } from '../lib/instance'
import { rpcUrlFor } from './chain-config'
import { sendAlert } from './alert-channel'

/** 水位类告警去重窗口（同一链同一类型 15 分钟一次）。 */
const ALERT_DEDUPE_MS = 15 * 60_000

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

/**
 * 由 RPC 入口推导 Keel 池状态地址：
 *   · 旧 B 端入口：`/v1/wallet/chain/rpc/<chain>` → `/v1/wallet/chain/status`
 *   · 独立 HA 入口：`/v1/jsonrpc/<chain>` → `/v1/wallet/chain/status`
 * `KEEL_STATUS_URL` 可显式覆盖（例如专线 / 代理）。
 */
export function deriveKeelStatusUrl(base: string, override = ''): string | null {
  const explicit = override.trim()
  if (explicit) return explicit
  if (!base) return null
  if (base.includes('/wallet/chain/rpc/')) {
    return base.replace(/\/wallet\/chain\/rpc\/[^/]+$/, '/wallet/chain/status')
  }
  try {
    const url = new URL(base)
    if (url.hostname === 'rpc.keel.codes' && url.pathname.startsWith('/v1/jsonrpc/')) {
      return `${url.origin}/v1/wallet/chain/status`
    }
  } catch {
    // 非合法 URL：交由调用方按「未知入口」处理
  }
  return null
}

/** Keel status 端点（显式覆盖优先，否则由 CHAIN_RPC_URL 推导）。 */
function statusUrl(): string | null {
  return deriveKeelStatusUrl(rpcUrlFor('bsc'), config.keelStatusUrl)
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

      // 仅主实例推送告警：每个 worker 都会轮询 /health 快照，但通道只应响一次。
      if (isPrimaryInstance()) {
        const emit = (type: string, payload: Record<string, unknown>) =>
          void sendAlert(type, payload, {
            dedupeKey: `${type}:${name}`,
            dedupeMs: ALERT_DEDUPE_MS,
          })
        if (newExhausted > 0) {
          emit('platform.keel_rpm_exhausted', {
            chain: name,
            newExhausted,
            rpmExhausted: summary.rpmExhausted,
          })
        }
        if (newRejected > 0) {
          emit('platform.keel_getlogs_rejected', {
            chain: name,
            newRejected,
            getLogsRejected: summary.getLogsRejected,
          })
        }
        if (summary.active === 0) {
          emit('platform.keel_chain_down', { chain: name, total: summary.total })
        }
        if ((summary.peak?.pct ?? 0) >= 0.9) {
          emit('platform.keel_rpm_high', { chain: name, peak: summary.peak })
        }
      }
    }
    snapshot = { fetchedAt: new Date().toISOString(), ok: true, chains }
  } catch (err) {
    const message = (err as Error).message
    snapshot = { fetchedAt: new Date().toISOString(), ok: false, error: message }
    console.warn(`[keel-status] fetch failed: ${message}`)
    if (isPrimaryInstance()) {
      void sendAlert(
        'platform.keel_status_failed',
        { error: message },
        { dedupeKey: 'platform.keel_status_failed', dedupeMs: ALERT_DEDUPE_MS },
      )
    }
  }
}

// 每个 worker 都跑：开销只是一次 GET/5min，但 /health 由两个 worker 轮询承接，
// 只在 0 号实例跑会让另一半请求拿到 keel=null。
export function startKeelStatusMonitor(): NodeJS.Timeout | null {
  const raw = process.env.KEEL_STATUS_POLL_INTERVAL_SEC
  const sec = raw === undefined || raw === '' ? 300 : Number(raw)
  if (!Number.isFinite(sec) || sec <= 0) {
    console.log('[keel-status] disabled (KEEL_STATUS_POLL_INTERVAL_SEC <= 0)')
    return null
  }

  const url = statusUrl()
  if (!url) {
    console.log('[keel-status] CHAIN_RPC_URL is not Keel chain-rpc; monitor disabled (set KEEL_STATUS_URL to override)')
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
