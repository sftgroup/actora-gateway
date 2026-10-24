// Actora Gateway — GET /api/v1/chain/plans/:planId 单测。
// 回归：PlanDetail 里的 bigint 字段必须全部转字符串，否则 res.json 抛
// TypeError: Do not know how to serialize a BigInt（生产 500）。
import { describe, it, expect, beforeEach, vi } from 'vitest'
import express from 'express'
import request from 'supertest'

const getPlanMock = vi.hoisted(() => vi.fn())

vi.mock('../src/services/chain-data-reader', () => ({
  chainDataReader: {
    isChainConfigured: () => true,
    getPlan: getPlanMock,
  },
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}))

vi.mock('../src/services/subscription-access', () => ({
  hasSubscriptionAccess: vi.fn(),
}))

vi.mock('../src/services/chain-config', () => ({
  normalizeChain: (value: unknown, fallback: string) => {
    const raw = String(value ?? '').trim().toLowerCase()
    if (!raw) return fallback
    return ['bsc', 'ethereum', 'base', 'sepolia'].includes(raw) ? raw : null
  },
}))

vi.mock('../src/middleware/error-handler', () => ({
  BadRequestError: class BadRequestError extends Error {},
}))

import chainRouter from '../src/routes/chain'

const app = express()
app.use(express.json())
app.use('/api/v1/chain', chainRouter)

/** 与 SDK PlanDetail 同形的 plan（5 个 bigint 字段）。 */
function planDetail() {
  return {
    planId: 1,
    agentId: 1,
    creator: '0x8017925F7eEcA3713F03983113788321891F7D1f',
    price: 1000000000000000n,
    period: 'month',
    active: true,
    payToken: '0x0000000000000000000000000000000000000000',
    trialDays: 0,
    name: 'BSC 月度订阅',
    description: 'd',
    planType: 0,
    subscriptionPrice: 1000000000000000n,
    usagePrice: 0n,
    billingPeriod: 2,
    maxUsage: 0n,
    totalUsageLimit: 0n,
    platformFeePercentage: 250,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('GET /api/v1/chain/plans/:planId', () => {
  it('5 个 bigint 字段全部序列化为字符串（不再 500）', async () => {
    getPlanMock.mockResolvedValue(planDetail())

    const res = await request(app).get('/api/v1/chain/plans/1?chain=bsc')

    expect(res.status).toBe(200)
    expect(res.body.chain).toBe('bsc')
    expect(res.body.plan).toMatchObject({
      planId: 1,
      agentId: 1,
      name: 'BSC 月度订阅',
      billingPeriod: 2,
      platformFeePercentage: 250,
    })
    expect(res.body.plan.price).toBe('1000000000000000')
    expect(res.body.plan.subscriptionPrice).toBe('1000000000000000')
    expect(res.body.plan.usagePrice).toBe('0')
    expect(res.body.plan.maxUsage).toBe('0')
    expect(res.body.plan.totalUsageLimit).toBe('0')
  })

  it('非法 planId → 400，不查链', async () => {
    const res = await request(app).get('/api/v1/chain/plans/0?chain=bsc')

    expect(res.status).toBe(400)
    expect(getPlanMock).not.toHaveBeenCalled()
  })
})
