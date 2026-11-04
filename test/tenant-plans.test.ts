// ---------------------------------------------------------------------------
// Actora Gateway — 套餐生效（applyPlanToTenant）
// ---------------------------------------------------------------------------
// 换套餐必须把 plans 上的 quota_daily / rate_limit_rpm / max_concurrent 一并
// 落到 tenants（auth 中间件只读 tenants），否则「已升级但限额没变」。
// ---------------------------------------------------------------------------
import { beforeEach, describe, expect, it, vi } from 'vitest'

const queryMock = vi.hoisted(() => vi.fn())

vi.mock('../src/lib/db', () => ({ getPool: () => ({ query: queryMock }) }))

import { applyPlanToTenant, findTenantIdByWallet } from '../src/services/tenant-plans'

beforeEach(() => {
  queryMock.mockReset()
})

describe('applyPlanToTenant', () => {
  it('把套餐三项限额同步到 tenants，并返回生效值', async () => {
    queryMock.mockResolvedValue({
      rows: [{
        tenant_id: 't-1',
        plan_slug: 'pro',
        quota_daily: '500000',
        rate_limit_rpm: 60,
        max_concurrent: 5,
      }],
    })

    await expect(applyPlanToTenant('t-1', 'p-pro')).resolves.toEqual({
      tenantId: 't-1',
      planSlug: 'pro',
      quotaDaily: '500000',
      rateLimitRpm: 60,
      maxConcurrent: 5,
    })

    const [sql, params] = queryMock.mock.calls[0]
    expect(String(sql)).toContain('quota_daily = p.quota_daily')
    expect(String(sql)).toContain('rate_limit_rpm = p.rate_limit_rpm')
    expect(String(sql)).toContain('max_concurrent = p.max_concurrent')
    expect(params).toEqual(['t-1', 'p-pro', false])
  })

  it('resetQuota=true 时清空当日已用量', async () => {
    queryMock.mockResolvedValue({
      rows: [{ tenant_id: 't-1', plan_slug: 'enterprise', quota_daily: '5000000', rate_limit_rpm: 300, max_concurrent: 20 }],
    })
    await applyPlanToTenant('t-1', 'p-ent', { resetQuota: true })
    expect(queryMock.mock.calls[0][1]).toEqual(['t-1', 'p-ent', true])
  })

  it('租户或套餐不存在 / 套餐已停用 → null', async () => {
    queryMock.mockResolvedValue({ rows: [] })
    await expect(applyPlanToTenant('t-x', 'p-x')).resolves.toBeNull()
  })

  it('支持传入事务 client', async () => {
    const client = { query: vi.fn().mockResolvedValue({ rows: [{ tenant_id: 't-2', plan_slug: 'free', quota_daily: '5000', rate_limit_rpm: 5, max_concurrent: 1 }] }) }
    const out = await applyPlanToTenant('t-2', 'p-free', { executor: client })
    expect(out?.planSlug).toBe('free')
    expect(client.query).toHaveBeenCalledTimes(1)
    expect(queryMock).not.toHaveBeenCalled()
  })
})

describe('findTenantIdByWallet', () => {
  it('命中 → 返回 id', async () => {
    queryMock.mockResolvedValue({ rows: [{ id: 't-9' }] })
    await expect(findTenantIdByWallet('0xAbC')).resolves.toBe('t-9')
    expect(String(queryMock.mock.calls[0][0])).toContain('LOWER(wallet_address) = LOWER($1)')
  })

  it('未命中 → null', async () => {
    queryMock.mockResolvedValue({ rows: [] })
    await expect(findTenantIdByWallet('0xdead')).resolves.toBeNull()
  })
})
