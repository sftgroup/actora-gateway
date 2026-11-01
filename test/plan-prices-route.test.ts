// Actora Gateway — 计划美元定价路由单测（/api/v1/agents/:chain/:agentId/plans/:planId/price）
// 覆盖：参数校验 400 / 计划不存在 404 / 公开读取（usd vs derived）/
//       未登录 401 / 非 owner 403 / 中心化写价同步 wei / 撤销无记录 404。
// DB、鉴权、owner 校验全 mock，无网络。
import { describe, it, expect, beforeEach, vi } from 'vitest'
import express from 'express'
import request from 'supertest'

const queryMock = vi.hoisted(() => vi.fn())
const ownerMock = vi.hoisted(() => vi.fn())
const nativeUsdPriceMock = vi.hoisted(() => vi.fn())
const chainGetPlanMock = vi.hoisted(() => vi.fn())

vi.mock('../src/lib/db', () => ({ getPool: () => ({ query: queryMock }) }))
vi.mock('../src/config', () => ({ config: { fiatTokenUsdPrice: 1 } }))
vi.mock('../src/services/payout', () => ({ nativeUsdPrice: nativeUsdPriceMock }))
vi.mock('../src/services/stripe', () => ({ weiToCents: () => 4242 }))
// 链上兜底读：默认「读不到」，需要时在用例里给值（避免单测触网）。
vi.mock('../src/services/chain-data-reader', () => ({ chainDataReader: { getPlan: chainGetPlanMock } }))

// 鉴权：带 Authorization 视为已登录（钱包固定 0xowner）。
vi.mock('../src/middleware/auth', () => ({
  apiKeyAuth: (_req: any, _res: any, next: any) => next(),
  authMiddleware: (req: any, res: any, next: any) => {
    if (!req.headers.authorization) {
      res.status(401).json({ error: 'Missing or invalid Authorization header' })
      return
    }
    req.tenant = { id: 't1', walletAddress: '0xowner' }
    next()
  },
}))

// 复用上架路由的三件套（链/ID 解析 + owner 闸门），此处只 mock 归属判定。
vi.mock('../src/routes/agent-listings', () => ({
  parseListingChain: (v: unknown) => {
    const raw = String(v ?? '').trim().toLowerCase()
    return ['bsc', 'ethereum', 'base', 'central'].includes(raw) ? raw : null
  },
  parseListingAgentId: (chain: string, v: unknown) => {
    const raw = String(v ?? '').trim()
    if (chain === 'central') return /^-\d+$/.test(raw) ? Number(raw) : null
    return /^\d+$/.test(raw) ? Number(raw) : null
  },
  authorizeOwner: ownerMock,
}))

import planPricesRouter from '../src/routes/plan-prices'

const app = express()
app.use(express.json())
app.use('/api/v1/agents', planPricesRouter)

const URL = '/api/v1/agents/bsc/42/plans/7/price'

beforeEach(() => {
  queryMock.mockReset()
  ownerMock.mockReset().mockResolvedValue({ ok: true, address: '0xowner', central: false })
  nativeUsdPriceMock.mockReset().mockReturnValue(3000)
  chainGetPlanMock.mockReset().mockRejectedValue(new Error('plan not found'))
})

describe('GET /api/v1/agents/:chain/:agentId/plans/:planId/price', () => {
  it('链或 ID 非法 → 400', async () => {
    expect((await request(app).get('/api/v1/agents/xxx/42/plans/7/price')).status).toBe(400)
    expect((await request(app).get('/api/v1/agents/bsc/-42/plans/7/price')).status).toBe(400)
    expect((await request(app).get('/api/v1/agents/bsc/42/plans/abc/price')).status).toBe(400)
  })

  it('计划不存在 → 404', async () => {
    queryMock.mockResolvedValue({ rows: [] })
    const res = await request(app).get(URL)
    expect(res.status).toBe(404)
  })

  it('索引缺行但链上计划存在 → 回链上读（否则作者无法给真实计划定价）', async () => {
    queryMock.mockResolvedValue({ rows: [] })
    chainGetPlanMock.mockResolvedValue({ agentId: 42, price: 10n ** 18n })
    const res = await request(app).get(URL)
    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({ priceUsdCents: null, source: 'derived' })
  })

  it('链上 planId 属于别的 agent → 仍 404（不串号）', async () => {
    queryMock.mockResolvedValue({ rows: [] })
    chainGetPlanMock.mockResolvedValue({ agentId: 43, price: 10n ** 18n })
    const res = await request(app).get(URL)
    expect(res.status).toBe(404)
  })

  it('已按美元定价 → source=usd，美元价即有效价', async () => {
    queryMock.mockImplementation((sql: string) =>
      sql.includes('plan_usd_prices')
        ? Promise.resolve({ rows: [{ price_usd_cents: 1500 }] })
        : Promise.resolve({ rows: [{ price: String(10n ** 18n) }] })
    )
    const res = await request(app).get(URL)
    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({ priceUsdCents: 1500, effectiveUsdCents: 1500, source: 'usd' })
  })

  it('未定价 → source=derived（按汇率折算，便于前端显示）', async () => {
    queryMock.mockImplementation((sql: string) =>
      sql.includes('plan_usd_prices')
        ? Promise.resolve({ rows: [] })
        : Promise.resolve({ rows: [{ price: String(10n ** 18n) }] })
    )
    const res = await request(app).get(URL)
    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({ priceUsdCents: null, effectiveUsdCents: 4242, source: 'derived' })
  })
})

describe('PUT /api/v1/agents/:chain/:agentId/plans/:planId/price', () => {
  it('未登录 → 401', async () => {
    const res = await request(app).put(URL).send({ priceUsdCents: 990 })
    expect(res.status).toBe(401)
  })

  it('美分非法（负数 / 小数 / 超上限）→ 400', async () => {
    for (const bad of [-1, 9.9, 10_000_001, '990']) {
      const res = await request(app).put(URL).set('Authorization', 'Bearer t').send({ priceUsdCents: bad })
      expect(res.status).toBe(400)
    }
    expect(ownerMock).not.toHaveBeenCalled()
  })

  it('非 owner → 403（沿用上架闸门）', async () => {
    queryMock.mockResolvedValue({ rows: [{ price: '1' }] })
    ownerMock.mockResolvedValue({ ok: false, status: 403, code: 'NOT_OWNER', message: '不是 owner' })
    const res = await request(app).put(URL).set('Authorization', 'Bearer t').send({ priceUsdCents: 990 })
    expect(res.status).toBe(403)
    expect(res.body.error).toBe('NOT_OWNER')
  })

  it('链上计划：只写美元镜像，不动链上 wei', async () => {
    queryMock.mockImplementation((sql: string) => {
      if (sql.includes('INSERT INTO plan_usd_prices')) return Promise.resolve({ rows: [] })
      return Promise.resolve({ rows: [{ price: String(10n ** 18n) }] })
    })
    const res = await request(app).put(URL).set('Authorization', 'Bearer t').send({ priceUsdCents: 990 })
    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({ priceUsdCents: 990, source: 'usd' })
    const upsert = queryMock.mock.calls.find(([sql]) => String(sql).includes('INSERT INTO plan_usd_prices'))
    expect(upsert?.[1]).toEqual(['bsc', 42, 7, 990, '0xowner'])
    // 不应出现 UPDATE central_plans / 链上写
    expect(queryMock.mock.calls.some(([sql]) => String(sql).includes('UPDATE central_plans'))).toBe(false)
  })

  it('中心化计划：同步重算内部 wei（x402 / AA 与卡支付同价）', async () => {
    queryMock.mockImplementation((sql: string) => {
      if (sql.includes('UPDATE central_plans')) return Promise.resolve({ rows: [] })
      if (sql.includes('INSERT INTO plan_usd_prices')) return Promise.resolve({ rows: [] })
      return Promise.resolve({ rows: [{ price_wei: String(10n ** 19n) }] })
    })
    const res = await request(app)
      .put('/api/v1/agents/central/-5/plans/3/price')
      .set('Authorization', 'Bearer t')
      .send({ priceUsdCents: 1000 })
    expect(res.status).toBe(200)
    const update = queryMock.mock.calls.find(([sql]) => String(sql).includes('UPDATE central_plans'))
    // $10 @ $1/枚 → 10 枚 = 1e19 wei
    expect(update?.[1]).toEqual([String(10n ** 19n), -5, 3])
  })
})

describe('DELETE /api/v1/agents/:chain/:agentId/plans/:planId/price', () => {
  it('未设置过美元价 → 404', async () => {
    queryMock.mockResolvedValue({ rowCount: 0 })
    const res = await request(app).delete(URL).set('Authorization', 'Bearer t')
    expect(res.status).toBe(404)
  })

  it('撤销成功 → 回退到汇率折算', async () => {
    queryMock.mockResolvedValue({ rowCount: 1 })
    const res = await request(app).delete(URL).set('Authorization', 'Bearer t')
    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({ success: true, source: 'derived' })
  })
})
