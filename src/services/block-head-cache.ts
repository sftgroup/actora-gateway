// ---------------------------------------------------------------------------
// Actora Gateway — 跨进程共享的 eth_blockNumber 短缓存
// ---------------------------------------------------------------------------
// g3 A2A worker（任务发现）与 g5 reputation-indexer（信誉扫描）都会周期性读取
// 各链最新块高。两个进程各自直连会重复消耗共享 Keel RPC 配额（曾集中触发 429）。
// 这里以 Redis 为共享层做短 TTL 缓存 + 进程内 in-flight 去重：
//   · 命中 → 返回缓存块高；
//   · 未命中 → 调 fetchHead 并回写 TTL；
//   · Redis 不可用 / 命令异常 → 直接透传 fetchHead（不阻断链上扫描）。
// 块高略旧只会让「日志扫描上限」延后一个 TTL，不用于资金/结算判定。
// ---------------------------------------------------------------------------

import Redis from 'ioredis'
import { config } from '../config'
import type { ChainKey } from './chain-config'

const DEFAULT_TTL_MS = 10_000
const KEY_PREFIX = 'rpc:blockhead:'

/** 缓存 TTL（ms）：env `RPC_BLOCK_HEAD_CACHE_MS`，默认 10s；<=0 关闭缓存。导出仅为单测。 */
export function blockHeadCacheTtlMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.RPC_BLOCK_HEAD_CACHE_MS
  const n = Number(raw)
  return raw !== undefined && raw.trim() !== '' && Number.isFinite(n) && n >= 0
    ? Math.trunc(n)
    : DEFAULT_TTL_MS
}

/** 仅依赖 get/set 的最小 Redis 接口（便于单测注入假实现）。 */
export type RedisLike = Pick<Redis, 'get' | 'set'>

export interface SharedBlockNumberDeps {
  redis: () => RedisLike | null
  ttlMs?: () => number
}

/**
 * 构造共享块高读取函数。`redis()` 返回 null 时退化为无缓存。
 * 同一实例内对同一 chain 的并发未命中会合并成一次 fetchHead。
 */
export function createSharedBlockNumber(deps: SharedBlockNumberDeps) {
  const inflight = new Map<string, Promise<number>>()

  return async function getSharedBlockNumber(
    chain: ChainKey,
    fetchHead: () => Promise<number>,
  ): Promise<number> {
    const ttlMs = deps.ttlMs ? deps.ttlMs() : blockHeadCacheTtlMs()
    if (ttlMs <= 0) return fetchHead()

    const key = `${KEY_PREFIX}${chain}`
    const redis = deps.redis()
    if (redis) {
      try {
        const cached = await redis.get(key)
        if (cached !== null) {
          const n = Number(cached)
          if (Number.isSafeInteger(n) && n > 0) return n
        }
      } catch { /* 缓存读失败 → 回退直连 */ }
    }

    const existing = inflight.get(key)
    if (existing) return existing

    const task = (async () => {
      try {
        const head = await fetchHead()
        if (redis && Number.isSafeInteger(head) && head > 0) {
          try { await redis.set(key, String(head), 'PX', ttlMs) } catch { /* best effort */ }
        }
        return head
      } finally {
        inflight.delete(key)
      }
    })()
    inflight.set(key, task)
    return task
  }
}

// 进程内单例 Redis：连接失败后置 null 并禁用缓存（不再每轮重建客户端）。
let client: Redis | null | undefined

function redisClient(): RedisLike | null {
  if (client !== undefined) return client
  const c = new Redis(config.redisUrl, {
    lazyConnect: true,
    maxRetriesPerRequest: 1,
    enableOfflineQueue: false,
  })
  c.on('error', () => { /* 背景缓存失败静默，避免日志刷屏 */ })
  client = c
  c.connect().catch(() => {
    client = null
    try { c.disconnect() } catch { /* ignore */ }
  })
  return c
}

export const getSharedBlockNumber = createSharedBlockNumber({ redis: redisClient })
