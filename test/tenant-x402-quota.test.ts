// ---------------------------------------------------------------------------
// Actora Gateway — x402 额度展示（P2）
// ---------------------------------------------------------------------------
// 租户侧 GET /tenant/x402-quota 与管理员 PATCH /admin/tenants/:id 的额度覆盖。
// ---------------------------------------------------------------------------
import { beforeEach, describe, expect, it, vi } from 'vitest'
import express from 'express'
import request from 'supertest'

const queryMock = vi.hoisted(() => vi.fn())
const getTenantQuotaMock = vi.hoisted(() => vi.fn())

vi.mock('../src/lib/db', () => ({
  getPool: () => ({ query: queryMock, connect: vi.fn() }),
}))
vi.mock('../src/services/x402-settlement-quota', () => ({
  getTenantSettlementQuota: getTenantQuotaMock,
}))
vi.mock('../src/middleware/adminAuth', () => ({ adminAuth: (_req: any, _res: any, next: any) => next() }))
vi.mock('../src/services/chain-data-reader', () => ({
  chainDataReader: {},
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}))
vi.mock('../src/routes/admin-finance', () => ({ default: express.Router() }))
vi.mock('../src/routes/admin-partners', () => ({ default: express.Router() }))
vi.mock('../src/routes/admin-entitlements', () => ({ default: express.Router() }))
vi.mock('../src/routes/admin-runs', () => ({ default: express.Router() }))

import internalTenantRouter from '../src/routes/internal-tenant'
import adminRouter from '../src/routes/admin'

const tenantApp = express()
tenantApp.use(express.json())
tenantApp.use((req: any, _res, next) => {
  req.tenant = { id: 't-1', walletAddress: '0xowner', planId: null }
  next()
})
tenantApp.use('/internal/v1/tenant', internalTenantRouter)

const adminApp = express()
adminApp.use(express.json())
adminApp.use('/api/v1/admin', adminRouter)

beforeEach(() => {
  queryMock.mockReset()
  getTenantQuotaMock.mockReset()
})

describe('GET /internal/v1/tenant/x402-settlement-quota', () => {
  it('已计量：返回 included/used/remaining/percent/source 与最近结算', async () => {
    getTenantQuotaMock.mockResolvedValue({
      tenantId: 't-1',
      included: 2000,
      used: 500,
      reserved: 2,
      remaining: 1498,
      periodStart: '2026-11-01',
      source: 'plan',
    })
    queryMock.mockResolvedValue({
      rows: [{
        agent_id: 12,
        chain: 'base',
        tx_hash: `0x${'ab'.repeat(32)}`,
        payer: '0xcc',
        pay_to: '0xbb',
        amount_wei: '10000',
        kind: 'included',
        created_at: '2026-11-11T00:00:00.000Z',
      }],
    })

    const res = await request(tenantApp).get('/internal/v1/tenant/x402-settlement-quota')

    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({
      metered: true,
      period_start: '2026-11-01',
      included: 2000,
      used: 500,
      reserved: 2,
      remaining: 1498,
      usage_percent: 25,
      source: 'plan',
    })
    expect(res.body.recent).toHaveLength(1)
  })

  it('未绑定套餐：metered=false，仍返回空结算列表', async () => {
    getTenantQuotaMock.mockResolvedValue(null)
    queryMock.mockResolvedValue({ rows: [] })

    const res = await request(tenantApp).get('/internal/v1/tenant/x402-settlement-quota')

    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({
      metered: false,
      included: 0,
      used: 0,
      remaining: 0,
      usage_percent: 0,
      source: 'none',
      recent: [],
    })
  })
})

describe('PATCH /api/v1/admin/tenants/:id (x402 额度覆盖)', () => {
  it('设置 override → 落库为数字', async () => {
    queryMock.mockResolvedValue({ rows: [], rowCount: 1 })

    const res = await request(adminApp)
      .patch('/api/v1/admin/tenants/t-1')
      .send({ x402_settlements_override: 5000 })

    expect(res.status).toBe(200)
    const update = queryMock.mock.calls.find((c) =>
      String(c[0]).includes('x402_settlements_override = $1'),
    )
    expect(update?.[1]).toEqual([5000, 't-1'])
  })

  it('传 null → 清除 override（继承套餐）', async () => {
    queryMock.mockResolvedValue({ rows: [], rowCount: 1 })

    const res = await request(adminApp)
      .patch('/api/v1/admin/tenants/t-1')
      .send({ x402_settlements_override: null })

    expect(res.status).toBe(200)
    const update = queryMock.mock.calls.find((c) =>
      String(c[0]).includes('x402_settlements_override = $1'),
    )
    expect(update?.[1]).toEqual([null, 't-1'])
  })

  it('负数 / 小数 / 非数字 → 400，且不落库', async () => {
    for (const bad of [-1, 3.5, 'abc']) {
      queryMock.mockClear()
      const res = await request(adminApp)
        .patch('/api/v1/admin/tenants/t-1')
        .send({ x402_settlements_override: bad })
      expect(res.status).toBe(400)
      expect(queryMock.mock.calls.some((c) => String(c[0]).includes('x402_settlements_override = $1'))).toBe(false)
    }
  })

  it('未传字段 → 不改额度', async () => {
    queryMock.mockResolvedValue({ rows: [], rowCount: 1 })

    const res = await request(adminApp)
      .patch('/api/v1/admin/tenants/t-1')
      .send({ status: 'active' })

    expect(res.status).toBe(200)
    expect(queryMock.mock.calls.some((c) => String(c[0]).includes('x402_settlements_override = $1'))).toBe(false)
  })
})
