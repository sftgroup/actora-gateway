// ---------------------------------------------------------------------------
// Actora Gateway — 内部配额校验端点
// ---------------------------------------------------------------------------
// Conversation Service 在 resolver 确定 llmSource 后回调本端点；只有平台
// 模式的运行才会走到这里（BYOK 已在 resolver 侧排除）。
// ---------------------------------------------------------------------------
import { beforeEach, describe, expect, it, vi } from 'vitest'
import express from 'express'
import request from 'supertest'

const state = vi.hoisted(() => ({
  rows: [] as { id: string; quota_daily: string; quota_monthly: string | null }[],
  quota: null as null | { limitType: 'daily_quota' | 'monthly_quota'; limit: number; used: number },
  limits: null as null | { quotaDaily: number; quotaMonthly: number },
  sql: '',
}))

vi.mock('../src/config', () => ({ config: { orchestrateToken: 'test-token' } }))
vi.mock('../src/lib/db', () => ({
  getPool: () => ({
    query: async (sql: string) => {
      state.sql = sql
      return { rows: state.rows }
    },
  }),
}))
vi.mock('../src/services/tenant-quota', () => ({
  checkTenantQuota: async (_id: string, limits: { quotaDaily: number; quotaMonthly: number }) => {
    state.limits = limits
    return state.quota
  },
}))

import router from '../src/routes/internal-quota'

const app = express()
app.use('/api/v1/internal/quota-check', router)

beforeEach(() => {
  state.rows = []
  state.quota = null
  state.limits = null
  state.sql = ''
})

describe('GET /api/v1/internal/quota-check', () => {
  it('缺少 X-Orchestrate-Token → 401', async () => {
    const res = await request(app).get('/api/v1/internal/quota-check?wallet=0xabc')
    expect(res.status).toBe(401)
  })

  it('无对应租户 → 放行（匿名 / x402 不按套餐计量）', async () => {
    const res = await request(app)
      .get('/api/v1/internal/quota-check?wallet=0xabc')
      .set('X-Orchestrate-Token', 'test-token')
    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({ exceeded: false, reason: 'no tenant' })
  })

  it('配额未用尽 → exceeded=false，且月配额从 plans JOIN 取', async () => {
    state.rows = [{ id: 't-1', quota_daily: '5000', quota_monthly: '150000' }]
    const res = await request(app)
      .get('/api/v1/internal/quota-check?wallet=0xabc')
      .set('X-Orchestrate-Token', 'test-token')
    expect(res.body).toEqual({ exceeded: false })
    // tenants 表没有 quota_monthly 列；写错会 500 并触发 fail-open 放行。
    expect(state.sql).toContain('plans')
    expect(state.sql).toContain('p.quota_monthly')
    expect(state.limits).toEqual({ quotaDaily: 5000, quotaMonthly: 150000 })
  })

  it('plan_id 缺失 → 月配额按日额 ×30 兜底（不传 0）', async () => {
    state.rows = [{ id: 't-1', quota_daily: '5000', quota_monthly: null }]
    state.quota = { limitType: 'monthly_quota', limit: 150000, used: 150000 }
    const res = await request(app)
      .get('/api/v1/internal/quota-check?wallet=0xabc')
      .set('X-Orchestrate-Token', 'test-token')
    expect(res.body).toMatchObject({ exceeded: true, limit: 150000 })
    expect(state.limits).toEqual({ quotaDaily: 5000, quotaMonthly: 150000 })
  })

  it('日配额用尽 → 回传 limit_type / limit / used', async () => {
    state.rows = [{ id: 't-1', quota_daily: '5000', quota_monthly: '150000' }]
    state.quota = { limitType: 'daily_quota', limit: 5000, used: 5000 }
    const res = await request(app)
      .get('/api/v1/internal/quota-check?wallet=0xabc')
      .set('X-Orchestrate-Token', 'test-token')
    expect(res.body).toEqual({
      exceeded: true,
      limit_type: 'daily_quota',
      limit: 5000,
      used: 5000,
    })
  })
})
