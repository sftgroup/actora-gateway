// ---------------------------------------------------------------------------
// Actora Gateway — 租户配额判定（usage_logs 实算，T5）
// ---------------------------------------------------------------------------
import { beforeEach, describe, expect, it, vi } from 'vitest'

const queryMock = vi.hoisted(() => vi.fn())

vi.mock('../src/lib/db', () => ({ getPool: () => ({ query: queryMock }) }))

import { checkTenantQuota, estimateTokens, readTenantUsage } from '../src/services/tenant-quota'

beforeEach(() => {
  queryMock.mockReset()
  queryMock.mockResolvedValue({ rows: [{ daily: '120', monthly: '2000' }] })
})

describe('readTenantUsage', () => {
  it('把 SUM 的字符串结果转成数字', async () => {
    await expect(readTenantUsage('t-1')).resolves.toEqual({ daily: 120, monthly: 2000 })
  })

  it('没有行时回落 0', async () => {
    queryMock.mockResolvedValue({ rows: [] })
    await expect(readTenantUsage('t-1')).resolves.toEqual({ daily: 0, monthly: 0 })
  })
})

describe('checkTenantQuota', () => {
  it('日 / 月都为 0（不限）→ 直接放行且不查库', async () => {
    await expect(checkTenantQuota('t-1', { quotaDaily: 0, quotaMonthly: 0 })).resolves.toBeNull()
    expect(queryMock).not.toHaveBeenCalled()
  })

  it('日配额用尽 → daily_quota', async () => {
    await expect(checkTenantQuota('t-1', { quotaDaily: 100, quotaMonthly: 0 }))
      .resolves.toEqual({ limitType: 'daily_quota', limit: 100, used: 120 })
  })

  it('日配额未满、月配额用尽 → monthly_quota', async () => {
    await expect(checkTenantQuota('t-1', { quotaDaily: 5000, quotaMonthly: 1000 }))
      .resolves.toEqual({ limitType: 'monthly_quota', limit: 1000, used: 2000 })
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
