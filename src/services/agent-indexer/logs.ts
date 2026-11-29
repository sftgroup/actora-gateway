// ---------------------------------------------------------------------------
// Actora Gateway — Agent Indexer / getLogs polling primitives
// ---------------------------------------------------------------------------
// Shared constants, per-chain getLogs span/queue state, adaptive range fetch
// and history-chunk fetch (RPM-aware). Single source of module-level state.
// ---------------------------------------------------------------------------

import { ethers } from 'ethers'
import type { ChainKey } from '../chain-config'

/**
 * 日志轮询器 —— 替代 ethers `contract.on()`。
 *
 * 公共 RPC（publicnode 等）对 `eth_newFilter` 要求个人 token，直接返回
 * `Archive requests require a personal token`，导致事件订阅整体失效。这里改用
 * `eth_getLogs`（queryFilter）按固定间隔拉取最近区块：不依赖 filter id，
 * 也不请求历史状态，公共节点可用。
 *
 * 基线：传了 `cursor` 的 poller 有持久化游标（`indexer_cursors`），重启后从上次扫到的块
 * 续扫，停机窗口内的事件不丢；未传时沿用「启动时最新块」，更早的事件由各
 * `sync*History()` 的启动回填补齐。
 *
 * 限流（Keel 上游 publicnode 仅 60 rpm）防控：
 *  - 每链只开一个 poller，多个事件用 OR topics 合并成一次 `eth_getLogs`；
 *  - 高频事件（owner 变更）30s 一轮，低频事件（plan / 订阅）60s 一轮；
 *    失败指数退避（30s → 300s），避免 503 时形成重试风暴；
 *  - 仅 pm2 集群的 0 号实例启动（见 indexerOwner()）。
 */
export const POLL_INTERVAL_MS = 30_000
/**
 * 低频事件（建 plan / 订阅生命周期）的轮询间隔。
 *
 * bsc 稳态已经压到 8 次/分（4 个 poller × 2），刚好等于 Keel 侧目标上限，
 * 一次重启补拉或上游重试就会越线。这两类事件变更频率极低（运营建套餐、
 * 用户订阅），60s 延迟无业务影响，留出余量后 bsc → 6 次/分。
 */
export const LOW_FREQ_POLL_INTERVAL_MS = 60_000
export const POLL_CHUNK_BLOCKS = 2_000
/** 单次 eth_getLogs 的最小跨度（上游按「结果条数」限流时，最终退到逐块请求）。 */
const MIN_GETLOGS_SPAN = 1
/**
 * 同一链两次 eth_getLogs **发起**之间的最小间隔。
 *
 * 上游（Keel publicnode）对每链接口限 60 rpm，超限直接 `RPM_EXHAUSTED`。每链同时有
 * agent / plan / fee / subscription 四个轮询器，历史回填也会串在同一链上；跨度收敛到
 * 100（Base 硬限）后一个 2000 块的回填批次就是 20 次请求，旧的 250ms 间隔（≈240 rpm）
 * 会在批次中途被打断并把回填停在原地。上游 60 rpm 是**该 endpoint 的所有请求**共享的
 * （eth_blockNumber / eth_call 也在内），取 2s（≈30 rpm）给其他流量留一半额度。
 */
const GETLOGS_MIN_INTERVAL_MS = 2_000
/**
 * 历史回填时每块之间的额外停顿（在 `GETLOGS_MIN_INTERVAL_MS` 之外）。
 * 回填是长时间连续请求，额外留一点空隙给 watcher / 余额查询 / 用户请求共用同一个 key。
 */
export const HISTORY_BACKFILL_DELAY_MS = 1_500
// 公共 RPC 是负载均衡的多节点，`eth_blockNumber` 与紧随其后的 `eth_getLogs`
// 可能落到链头相差数块的节点上（BSC 实测差过 9 块），直接取 latest 会偶发
// "block range extends beyond current head block"。先留 2 块边距，命中该错误时
// 再按重新读取的链头收缩重试（见 startLogPoller 的 tick）。
export const POLL_HEAD_LAG = 2

/** `indexer_cursors.name`：IdentityRegistry Transfer 游标（每链一行）。 */
export const AGENT_TRANSFER_CURSOR = 'agent-transfer'
/** `indexer_cursors.name`：PlanCreated / SubscriptionCreated 历史扫描游标。 */
export const PLAN_HISTORY_CURSOR = 'plan-history'
export const SUBSCRIPTION_HISTORY_CURSOR = 'subscription-history'

/**
 * 每链「当前可用的 getLogs 跨度」。上游对单次请求返回的结果条数 / 区块跨度有
 * 隐藏上限，超限报 `limit exceeded`；命中后把跨度减半并记住，后续请求沿用。
 */
const logSpanByChain = new Map<ChainKey, number>()
/** 每链 getLogs 串行队列的队尾（避免并发请求被上游判为限流）。 */
const logQueueByChain = new Map<ChainKey, Promise<void>>()

function getLogSpan(chain: ChainKey): number {
  return logSpanByChain.get(chain) ?? POLL_CHUNK_BLOCKS
}

/**
 * 上游「跨度 / 结果条数超限」类错误（可通过缩小跨度解决，不是配额耗尽）。
 * 注意排除 429 / `too many requests` —— 那是速率限制，缩小跨度只会让它更慢。
 *
 * `over limit of N` 是 Base 上游（-16412）的原文：`Requested range is over limit of 100`，
 * 不匹配这一条会让轮询器一直按原跨度重试，永远追不上链头（2026-11 实测）。
 */
function isGetLogsLimitError(err: unknown): boolean {
  const msg = (err as Error)?.message ?? ''
  if (/rate limit|RPM_EXHAUSTED|too many requests|HTTP 429/i.test(msg)) return false
  return /over limit|limit exceeded|response size|too many (results|logs|blocks|entries)|range .*(too large|exceed)/i.test(msg)
}

/** 上游给出的单次跨度上限（`over limit of 100` → 100）；无提示返回 null。 */
function parseRangeLimit(err: unknown): number | null {
  const m = /over limit of (\d+)/i.exec((err as Error)?.message ?? '')
  return m ? Number(m[1]) : null
}

/**
 * 命中「跨度超限」时下一次该用的跨度；不是这类错误返回 null。
 *
 * 有上限提示就直接对齐（149 → 100），而不是二分（149 → 74）：否则同一段要多失败
 * 几轮才收敛，每个 tick 的失败都会触发最长 300s 退避。
 */
export function nextSpanOnLimitError(err: unknown, span: number): number | null {
  if (span <= MIN_GETLOGS_SPAN || !isGetLogsLimitError(err)) return null
  const hinted = parseRangeLimit(err)
  const next = hinted !== null ? Math.min(hinted, span - 1) : Math.floor(span / 2)
  return Math.max(MIN_GETLOGS_SPAN, next)
}

/** 负载均衡节点链头不一致导致的越界错误（换个更靠后的 toBlock 重试即可）。 */
export function isHeadLagError(err: unknown): boolean {
  return /beyond current head/i.test((err as Error)?.message ?? '')
}

/** 临时性传输错误（退避后重试；与「跨度超限」区分，不缩小跨度）。 */
function isTransientLogError(err: unknown): boolean {
  const msg = (err as Error)?.message ?? ''
  return /RPM_EXHAUSTED|rate limit|too many requests|HTTP 429|HTTP 50[234]|ETIMEDOUT|ECONNRESET|fetch failed|socket hang up/i.test(msg)
}

/** 每链最后一次 getLogs 的发起时刻（用于把整条链压在上游 60 rpm 以内）。 */
const lastLogCallAt = new Map<ChainKey, number>()

/** 同一链的 getLogs 串行执行，且两次**发起**之间至少间隔 GETLOGS_MIN_INTERVAL_MS。 */
async function withChainLogLock<T>(chain: ChainKey, fn: () => Promise<T>): Promise<T> {
  const prev = logQueueByChain.get(chain) ?? Promise.resolve()
  let release!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  logQueueByChain.set(chain, prev.then(() => gate))
  await prev
  try {
    const wait = (lastLogCallAt.get(chain) ?? 0) + GETLOGS_MIN_INTERVAL_MS - Date.now()
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait))
    lastLogCallAt.set(chain, Date.now())
    return await fn()
  } finally {
    release()
  }
}

/**
 * 拉取 [from, to] 的日志，带两类自愈：
 *   1. 上游报跨度 / 结果超限 → 该链跨度按上游提示（无提示则二分）收敛，重试**同一段**（不丢块）；
 *   2. 上游 429/503/超时 → 退避重试（最多 3 次），之后才上抛。
 * 调用方（轮询器 / 回填）在成功后才推进游标，失败即停在原地等下一轮。
 */
export async function fetchLogsAdaptive(
  chain: ChainKey,
  from: number,
  to: number,
  fetch: (fromBlock: number, toBlock: number) => Promise<ethers.Log[]>,
): Promise<ethers.Log[]> {
  const logs: ethers.Log[] = []
  let cursor = from
  let transientAttempts = 0
  while (cursor <= to) {
    const span = Math.min(getLogSpan(chain), to - cursor + 1)
    const end = cursor + span - 1
    try {
      const chunk = await withChainLogLock(chain, () => fetch(cursor, end))
      logs.push(...chunk)
      cursor = end + 1
      transientAttempts = 0
    } catch (err) {
      const nextSpan = nextSpanOnLimitError(err, span)
      if (nextSpan !== null) {
        logSpanByChain.set(chain, nextSpan)
        console.warn(
          `[agent-indexer] ${chain} getLogs ${cursor}-${end} rejected (${(err as Error).message.slice(0, 120)}), span ${span} → ${nextSpan}`
        )
        continue
      }
      if (isTransientLogError(err) && transientAttempts < 3) {
        transientAttempts += 1
        const wait = 2_000 * transientAttempts
        console.warn(
          `[agent-indexer] ${chain} getLogs ${cursor}-${end} transient failure (${(err as Error).message.slice(0, 120)}), retry in ${wait}ms`
        )
        await new Promise((resolve) => setTimeout(resolve, wait))
        continue
      }
      throw err
    }
  }
  return logs
}

/**
 * 历史回填单块：RPM 耗尽时等一个配额窗口再重试（最多 3 次）。
 *
 * 回填是本进程里最长的连续请求方，撞到上游额度就会整段停住到下次重启；
 * 等待重试可以让它自己续上，其余错误仍按原逻辑上抛（由调用方记录 paused 位置）。
 */
export async function fetchHistoryChunk(
  chain: ChainKey,
  from: number,
  to: number,
  fetch: (a: number, b: number) => Promise<ethers.Log[]>,
): Promise<ethers.Log[]> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await fetchLogsAdaptive(chain, from, to, fetch)
    } catch (err) {
      if (attempt >= 3 || !/RPM_EXHAUSTED/i.test((err as Error).message)) throw err
      console.warn(
        `[agent-indexer] ${chain} history ${from}-${to} RPM exhausted, wait 65s (retry ${attempt + 1}/3)`
      )
      await new Promise((r) => setTimeout(r, 65_000))
    }
  }
}
