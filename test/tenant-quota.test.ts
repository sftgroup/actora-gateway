// ---------------------------------------------------------------------------
// Actora Gateway — 租户配额判定（Redis 实时计数失败时回落 usage_logs 实算）
// ---------------------------------------------------------------------------
import { beforeEach, describe, expect, it, vi } from 'vitest'

const queryMock = vi.hoisted(() => vi.fn())
const creditsMock = vi.hoisted(() => vi.fn())

vi.mock('../src/lib/db', () => ({ getPool: () => ({ query: queryMock }) }))
// Redis 不可用 → readQuotaUsage 回落 readTenantUsage（DB 聚合）
vi.mock('../src/middleware/rate-limiter', () => ({
  getRedis: () => null,
  quotaMonthKey: (id: string) => `quota:month:${id}`,
}))
// 月度额度用尽时查 token 包余额（P4）
vi.mock('../src/services/tenant-credits', () => ({ getCreditBalance: creditsMock }))

import { checkTenantQuota, estimateTokens, readTenantQuotaLimits, readTenantUsage } from '../src/services/tenant-quota'

beforeEach(() => {
  queryMock.mockReset()
  queryMock.mockResolvedValue({ rows: [{ daily: '120', monthly: '2000' }] })
  creditsMock.mockReset()
  creditsMock.mockResolvedValue(0n)
})

describe('readTenantUsage', () => {
  it('把 SUM 的字符串结果转成数字', async () => {
    await expect(readTenantUsage('t-1')).resolves.toEqual({ daily: 120, monthly: 2000 })
  })

  it('没有行时回落 0', async () => {
    queryMock.mockResolvedValue({ rows: [] })
    await expect(readTenantUsage('t-1')).resolves.toEqual({ daily: 0, monthly: 0 })
  })

  it('统计口径包含平台 LLM 兜底（platform_agent）', async () => {
    await readTenantUsage('t-1')
    const sql = queryMock.mock.calls[0]![0] as string
    expect(sql).toContain("key_source IN ('platform', 'platform_agent')")
  })
})

describe('readTenantQuotaLimits', () => {
  it('无套餐时月额度按日额度 × 30', async () => {
    queryMock.mockResolvedValue({ rows: [{ quota_daily: '1000', quota_monthly: null }] })
    await expect(readTenantQuotaLimits('t-1')).resolves.toEqual({
      quotaDaily: 1000,
      quotaMonthly: 30000,
    })
  })

  it('套餐月额度优先', async () => {
    queryMock.mockResolvedValue({ rows: [{ quota_daily: '1000', quota_monthly: '50000' }] })
    await expect(readTenantQuotaLimits('t-1')).resolves.toEqual({
      quotaDaily: 1000,
      quotaMonthly: 50000,
    })
  })

  it('租户不存在时返回 0（fail-closed）', async () => {
    queryMock.mockResolvedValue({ rows: [] })
    await expect(readTenantQuotaLimits('t-1')).resolves.toEqual({ quotaDaily: 0, quotaMonthly: 0 })
  })
})

describe('checkTenantQuota', () => {
  it('日 / 月都为 0（无额度）→ 日配额立即超限，不再放行', async () => {
    await expect(checkTenantQuota('t-1', { quotaDaily: 0, quotaMonthly: 0 }))
      .resolves.toEqual({ limitType: 'daily_quota', limit: 0, used: 120 })
  })

  it('日配额用尽 → daily_quota', async () => {
    await expect(checkTenantQuota('t-1', { quotaDaily: 100, quotaMonthly: 0 }))
      .resolves.toEqual({ limitType: 'daily_quota', limit: 100, used: 120 })
  })

  it('日配额未满、月配额用尽且无包额度 → monthly_quota', async () => {
    await expect(checkTenantQuota('t-1', { quotaDaily: 5000, quotaMonthly: 1000 }))
      .resolves.toEqual({ limitType: 'monthly_quota', limit: 1000, used: 2000 })
  })

  it('日配额未满、月配额用尽但 token 包有余量 → 放行', async () => {
    creditsMock.mockResolvedValue(500_000n)
    await expect(checkTenantQuota('t-1', { quotaDaily: 5000, quotaMonthly: 1000 })).resolves.toBeNull()
  })

  it('日配额用尽时不查包额度（日额度是硬闸）', async () => {
    creditsMock.mockResolvedValue(500_000n)
    await expect(checkTenantQuota('t-1', { quotaDaily: 100, quotaMonthly: 1000 }))
      .resolves.toEqual({ limitType: 'daily_quota', limit: 100, used: 120 })
    expect(creditsMock).not.toHaveBeenCalled()
  })

  it('都未满 → null', async () => {
    await expect(checkTenantQuota('t-1', { quotaDaily: 5000, quotaMonthly: 150000 })).resolves.toBeNull()
  })
})

describe('estimateTokens', () => {
  it('4 字符 ≈ 1 token，向上取整', () => {
    expect(estimateTokens('abcd')).toBe(1)
    expect(estimateTokens('abcde')).toBe(2)
    expect(estimateTokens('ab', 'cd', 'efgh')).toBe(2)
    expect(estimateTokens('')).toBe(0)
  })
})
