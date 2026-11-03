// ---------------------------------------------------------------------------
// Actora Gateway — 配额中间件：月配额（T5）
// ---------------------------------------------------------------------------
// 日配额此前已有（Redis 计数器）；本轮补上自然月窗口与 updateQuota 的月累加。
// ---------------------------------------------------------------------------
import { beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({ store: new Map<string, string>() }))

vi.mock('ioredis', () => {
  class FakeRedis {
    connect() { return Promise.resolve() }
    async incr(key: string) {
      const v = Number(state.store.get(key) ?? 0) + 1
      state.store.set(key, String(v))
      return v
    }
    async decr(key: string) {
      const v = Number(state.store.get(key) ?? 0) - 1
      state.store.set(key, String(v))
      return v
    }
    async incrby(key: string, n: number) {
      const v = Number(state.store.get(key) ?? 0) + n
      state.store.set(key, String(v))
      return v
    }
    async get(key: string) { return state.store.get(key) ?? null }
    async expire() { return 1 }
  }
  return { default: FakeRedis }
})

vi.mock('../src/config', () => ({ config: { redisUrl: 'redis://test' } }))
vi.mock('../src/lib/db', () => ({ getPool: () => ({ query: vi.fn(async () => ({ rows: [] })) }) }))

import { quotaMonthKey, tenantRateLimiter, updateQuota } from '../src/middleware/rate-limiter'

function makeTenant(over: Record<string, unknown> = {}) {
  return {
    id: 't-1',
    walletAddress: '0x1111111111111111111111111111111111111111',
    planId: 'p-1',
    planSlug: 'free',
    quotaDaily: 0,
    quotaUsed: 0,
    quotaMonthly: 0,
    rateLimitRpm: 1000,
    maxConcurrent: 10,
    status: 'active',
    kind: 'user',
    allowParallelTasks: null,
    planFeatures: null,
    ...over,
  } as any
}

function makeRes() {
  const res: any = { statusCode: 200, body: null, listeners: {} as Record<string, () => void> }
  res.status = (code: number) => { res.statusCode = code; return res }
  res.json = (body: unknown) => { res.body = body; return res }
  res.on = (event: string, fn: () => void) => { res.listeners[event] = fn }
  return res
}

beforeEach(() => {
  state.store.clear()
})

describe('tenantRateLimiter — 月配额', () => {
  it('月配额用尽 → 429 monthly_quota', async () => {
    const tenant = makeTenant({ quotaMonthly: 100 })
    state.store.set(quotaMonthKey('t-1'), '100')
    const next = vi.fn()
    const res = makeRes()

    await tenantRateLimiter({ tenant } as any, res, next)

    expect(res.statusCode).toBe(429)
    expect(res.body.limit_type).toBe('monthly_quota')
    expect(res.body.used).toBe(100)
    expect(next).not.toHaveBeenCalled()
  })

  it('月配额未用尽 → 放行', async () => {
    const tenant = makeTenant({ quotaMonthly: 100 })
    state.store.set(quotaMonthKey('t-1'), '40')
    const next = vi.fn()
    const res = makeRes()

    await tenantRateLimiter({ tenant } as any, res, next)

    expect(next).toHaveBeenCalled()
    expect(res.json).toBeTypeOf('function')
    expect(res.body).toBeNull()
  })

  it('quotaMonthly=0（无套餐）→ 不判定', async () => {
    const tenant = makeTenant({ quotaMonthly: 0 })
    state.store.set(quotaMonthKey('t-1'), '999999')
    const next = vi.fn()
    const res = makeRes()

    await tenantRateLimiter({ tenant } as any, res, next)

    expect(next).toHaveBeenCalled()
  })
})

describe('updateQuota — 日 / 月双窗口累加', () => {
  it('同时累加日 key 与自然月 key', async () => {
    await updateQuota('t-9', 250)

    expect(state.store.get('quota:t-9')).toBe('250')
    expect(state.store.get(quotaMonthKey('t-9'))).toBe('250')
  })
})
