// Actora Gateway — 跨进程共享 eth_blockNumber 短缓存单测。
// 覆盖：TTL env 解析、命中/未命中、Redis 异常回退、TTL=0 关闭、并发未命中合并。
import { describe, it, expect, vi } from 'vitest'
import {
  blockHeadCacheTtlMs,
  createSharedBlockNumber,
  type RedisLike,
} from '../src/services/block-head-cache'

function makeRedis(initial?: Record<string, string>) {
  const store = new Map(Object.entries(initial ?? {}))
  const get = vi.fn(async (k: string) => store.get(k) ?? null)
  const set = vi.fn(async (k: string, v: string, ..._rest: unknown[]) => {
    store.set(k, v)
    return 'OK'
  })
  return { store, get, set, asRedis: { get, set } as unknown as RedisLike }
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

describe('blockHeadCacheTtlMs', () => {
  it('缺省 → 10s', () => {
    expect(blockHeadCacheTtlMs({})).toBe(10_000)
  })

  it('env 覆盖 / 0 关闭 / 非法回退', () => {
    expect(blockHeadCacheTtlMs({ RPC_BLOCK_HEAD_CACHE_MS: '3000' })).toBe(3000)
    expect(blockHeadCacheTtlMs({ RPC_BLOCK_HEAD_CACHE_MS: '0' })).toBe(0)
    expect(blockHeadCacheTtlMs({ RPC_BLOCK_HEAD_CACHE_MS: 'abc' })).toBe(10_000)
    expect(blockHeadCacheTtlMs({ RPC_BLOCK_HEAD_CACHE_MS: '' })).toBe(10_000)
  })
})

describe('createSharedBlockNumber', () => {
  it('未命中 → 调 fetchHead 并回写 TTL', async () => {
    const r = makeRedis()
    const cache = createSharedBlockNumber({ redis: () => r.asRedis, ttlMs: () => 10_000 })
    const fetchHead = vi.fn(async () => 12_345)

    await expect(cache('bsc', fetchHead)).resolves.toBe(12_345)
    expect(fetchHead).toHaveBeenCalledTimes(1)
    expect(r.set).toHaveBeenCalledWith('rpc:blockhead:bsc', '12345', 'PX', 10_000)
  })

  it('命中 → 直接用缓存值，不读链', async () => {
    const r = makeRedis({ 'rpc:blockhead:bsc': '900' })
    const cache = createSharedBlockNumber({ redis: () => r.asRedis, ttlMs: () => 10_000 })
    const fetchHead = vi.fn(async () => 1)

    await expect(cache('bsc', fetchHead)).resolves.toBe(900)
    expect(fetchHead).not.toHaveBeenCalled()
  })

  it('Redis 读异常 → 回退直连（不阻断扫描）', async () => {
    const redis = {
      get: vi.fn(async () => { throw new Error('redis down') }),
      set: vi.fn(async () => 'OK'),
    } as unknown as RedisLike
    const cache = createSharedBlockNumber({ redis: () => redis, ttlMs: () => 10_000 })
    const fetchHead = vi.fn(async () => 42)

    await expect(cache('bsc', fetchHead)).resolves.toBe(42)
    expect(fetchHead).toHaveBeenCalledTimes(1)
  })

  it('TTL=0 关闭缓存 → 每次都读链，不碰 Redis', async () => {
    const r = makeRedis()
    const cache = createSharedBlockNumber({ redis: () => r.asRedis, ttlMs: () => 0 })
    const fetchHead = vi.fn(async () => 7)

    await cache('bsc', fetchHead)
    await cache('bsc', fetchHead)

    expect(fetchHead).toHaveBeenCalledTimes(2)
    expect(r.get).not.toHaveBeenCalled()
  })

  it('Redis 不可用（null）→ 直接读链', async () => {
    const cache = createSharedBlockNumber({ redis: () => null })
    const fetchHead = vi.fn(async () => 5)

    await expect(cache('bsc', fetchHead)).resolves.toBe(5)
    expect(fetchHead).toHaveBeenCalledTimes(1)
  })

  it('同链并发未命中 → 只读一次链（in-flight 去重）', async () => {
    const r = makeRedis()
    const cache = createSharedBlockNumber({ redis: () => r.asRedis, ttlMs: () => 10_000 })
    let resolveHead!: (n: number) => void
    const fetchHead = vi.fn(() => new Promise<number>((res) => { resolveHead = res }))

    const a = cache('bsc', fetchHead)
    const b = cache('bsc', fetchHead)
    await flush()
    expect(fetchHead).toHaveBeenCalledTimes(1)

    resolveHead(777)
    await expect(a).resolves.toBe(777)
    await expect(b).resolves.toBe(777)
  })
})
