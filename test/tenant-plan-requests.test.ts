// ---------------------------------------------------------------------------
// Actora Gateway — T9-2 套餐链下开通申请
// ---------------------------------------------------------------------------
// 租户提交 → 后台审批。审批通过必须「套餐 + 三项限额」一起生效（applyPlanToTenant），
// 否则 B 端会停在旧档位。
// ---------------------------------------------------------------------------
import { beforeEach, describe, expect, it, vi } from 'vitest'
import express from 'express'
import request from 'supertest'

const queryMock = vi.hoisted(() => vi.fn())
const connectMock = vi.hoisted(() => vi.fn())

vi.mock('../src/lib/db', () => ({
  getPool: () => ({ query: queryMock, connect: connectMock }),
}))
vi.mock('../src/middleware/auth', () => ({
  authMiddleware: (req: any, _res: any, next: any) => {
    req.tenant = { id: 't-1', walletAddress: '0xowner', planId: null }
    next()
  },
  generateApiKey: vi.fn(),
  hashApiKey: vi.fn(),
}))
vi.mock('../src/middleware/adminAuth', () => ({ adminAuth: (_req: any, _res: any, next: any) => next() }))
vi.mock('../src/services/chain-data-reader', () => ({
  chainDataReader: {},
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}))
vi.mock('../src/routes/admin-finance', () => ({ default: express.Router() }))
vi.mock('../src/routes/admin-partners', () => ({ default: express.Router() }))
vi.mock('../src/routes/admin-entitlements', () => ({ default: express.Router() }))

import tenantRouter from '../src/routes/tenant'
import adminRouter from '../src/routes/admin'

const tenantApp = express()
tenantApp.use(express.json())
// tenant 路由本身不带鉴权（由父路由挂载 authMiddleware），测试里直接注入上下文。
tenantApp.use((req: any, _res, next) => {
  req.tenant = { id: 't-1', walletAddress: '0xowner', planId: null }
  next()
})
tenantApp.use('/api/v1/tenant', tenantRouter)

const adminApp = express()
adminApp.use(express.json())
adminApp.use('/api/v1/admin', adminRouter)

beforeEach(() => {
  queryMock.mockReset()
  connectMock.mockReset()
})

describe('POST /api/v1/tenant/plan-requests', () => {
  it('未给 plan 标识 → 400', async () => {
    const res = await request(tenantApp).post('/api/v1/tenant/plan-requests').send({})
    expect(res.status).toBe(400)
  })

  it('套餐不存在或停用 → 404', async () => {
    queryMock.mockResolvedValue({ rowCount: 0, rows: [] })
    const res = await request(tenantApp).post('/api/v1/tenant/plan-requests').send({ plan_slug: 'nope' })
    expect(res.status).toBe(404)
  })

  it('已有 pending 申请 → 409（不重复建单）', async () => {
    queryMock.mockImplementation((sql: string) => {
      if (String(sql).includes('FROM plans')) {
        return Promise.resolve({ rowCount: 1, rows: [{ id: 'p-pro', slug: 'pro', name: 'Pro', price_monthly: '29' }] })
      }
      return Promise.resolve({ rowCount: 1, rows: [{ id: 'req-1' }] })
    })
    const res = await request(tenantApp).post('/api/v1/tenant/plan-requests').send({ plan_slug: 'pro' })
    expect(res.status).toBe(409)
  })

  it('新建成功 → 201，回填 plan_slug / plan_name', async () => {
    queryMock.mockImplementation((sql: string) => {
      if (String(sql).includes('FROM plans')) {
        return Promise.resolve({ rowCount: 1, rows: [{ id: 'p-pro', slug: 'pro', name: 'Pro', price_monthly: '29' }] })
      }
      if (String(sql).includes('FROM tenant_plan_requests WHERE tenant_id')) {
        return Promise.resolve({ rowCount: 0, rows: [] })
      }
      return Promise.resolve({
        rowCount: 1,
        rows: [{ id: 'req-1', tenant_id: 't-1', plan_id: 'p-pro', status: 'pending', contact: 'a@b.c', note: '对公转账', created_at: '2026-11-04' }],
      })
    })
    const res = await request(tenantApp)
      .post('/api/v1/tenant/plan-requests')
      .send({ plan_slug: 'pro', contact: 'a@b.c', note: '对公转账' })
    expect(res.status).toBe(201)
    expect(res.body.request).toMatchObject({ status: 'pending', plan_slug: 'pro', plan_name: 'Pro' })
  })
})

describe('POST /api/v1/admin/plan-requests/:id/decide', () => {
  function clientMock(requestRow: Record<string, unknown>) {
    const clientQuery = vi.fn().mockImplementation((sql: string) => {
      const s = String(sql)
      if (s.includes('FOR UPDATE')) return Promise.resolve({ rowCount: 1, rows: [requestRow] })
      if (s.includes('UPDATE tenants t')) {
        return Promise.resolve({
          rowCount: 1,
          rows: [{ tenant_id: 't-1', plan_slug: 'pro', quota_daily: '500000', rate_limit_rpm: 60, max_concurrent: 5 }],
        })
      }
      return Promise.resolve({ rowCount: 1, rows: [] })
    })
    connectMock.mockResolvedValue({ query: clientQuery, release: vi.fn() })
    return clientQuery
  }

  it('decision 非法 → 400', async () => {
    const res = await request(adminApp).post('/api/v1/admin/plan-requests/r1/decide').send({ decision: 'ok' })
    expect(res.status).toBe(400)
  })

  it('申请不存在 → 404', async () => {
    connectMock.mockResolvedValue({
      query: vi.fn().mockResolvedValue({ rowCount: 0, rows: [] }),
      release: vi.fn(),
    })
    const res = await request(adminApp).post('/api/v1/admin/plan-requests/r1/decide').send({ decision: 'approved' })
    expect(res.status).toBe(404)
  })

  it('通过 → 套用套餐（含三项限额）并清空当日用量', async () => {
    const clientQuery = clientMock({ id: 'r1', tenant_id: 't-1', plan_id: 'p-pro', status: 'pending' })
    const res = await request(adminApp)
      .post('/api/v1/admin/plan-requests/r1/decide')
      .send({ decision: 'approved' })
    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({ success: true, decision: 'approved', applied: { planSlug: 'pro', rateLimitRpm: 60, maxConcurrent: 5 } })
    const applyCall = clientQuery.mock.calls.find(([sql]) => String(sql).includes('UPDATE tenants t'))
    expect(applyCall?.[1]).toEqual(['t-1', 'p-pro', true])
    expect(clientQuery.mock.calls.some(([sql]) => String(sql) === 'COMMIT')).toBe(true)
  })

  it('拒绝 → 不套用套餐，只落审批结果', async () => {
    const clientQuery = clientMock({ id: 'r2', tenant_id: 't-1', plan_id: 'p-pro', status: 'pending' })
    const res = await request(adminApp)
      .post('/api/v1/admin/plan-requests/r2/decide')
      .send({ decision: 'rejected', note: '资料不全' })
    expect(res.status).toBe(200)
    expect(res.body.applied).toBeNull()
    expect(clientQuery.mock.calls.some(([sql]) => String(sql).includes('UPDATE tenants t'))).toBe(false)
  })

  it('已审批过的申请 → 400（幂等保护）', async () => {
    clientMock({ id: 'r3', tenant_id: 't-1', plan_id: 'p-pro', status: 'approved' })
    const res = await request(adminApp).post('/api/v1/admin/plan-requests/r3/decide').send({ decision: 'approved' })
    expect(res.status).toBe(400)
  })
})
