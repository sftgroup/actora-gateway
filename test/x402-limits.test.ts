// Actora Gateway — x402 结算限流单测（RPM / 日上限 / 循环计数）
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { config } from '../src/config'
import {
  checkAgentRpm,
  checkTenantDailyLimit,
  countRecentSettlesByPayer,
  getTenantDailySettlements,
} from '../src/services/x402-limits'

const queryMock = vi.hoisted(() => vi.fn())
vi.mock('../src/lib/db', () => ({ getPool: () => ({ query: queryMock }) }))

const original = {
  rpm: config.x402AgentRpmLimit,
  daily: config.x402TenantDailyLimit,
  window: config.x402LoopWindowMinutes,
}

beforeEach(() => {
  queryMock.mockReset()
})

afterEach(() => {
  config.x402AgentRpmLimit = original.rpm
  config.x402TenantDailyLimit = original.daily
  config.x402LoopWindowMinutes = original.window
})

describe('checkAgentRpm', () => {
  it('达到上限 → limited，retryAfter=60', async () => {
    config.x402AgentRpmLimit = 10
    queryMock.mockResolvedValue({ rows: [{ n: 10 }] })

    await expect(checkAgentRpm(12)).resolves.toEqual({
      limited: true,
      count: 10,
      limit: 10,
      retryAfter: 60,
    })
  })

  it('未达上限 → 放行且 retryAfter=0', async () => {
    config.x402AgentRpmLimit = 10
    queryMock.mockResolvedValue({ rows: [{ n: 3 }] })

    await expect(checkAgentRpm(12)).resolves.toMatchObject({ limited: false, count: 3 })
  })

  it('limit<=0 视为关闭，不查库', async () => {
    config.x402AgentRpmLimit = 0

    await expect(checkAgentRpm(12)).resolves.toMatchObject({ limited: false, limit: 0 })
    expect(queryMock).not.toHaveBeenCalled()
  })
})

describe('getTenantDailySettlements / checkTenantDailyLimit', () => {
  it('按 UTC 自然日统计成功结算', async () => {
    queryMock.mockResolvedValue({ rows: [{ n: 7 }] })

    await expect(getTenantDailySettlements('tenant-1')).resolves.toBe(7)
    const [sql] = queryMock.mock.calls[0]
    expect(String(sql)).toContain("date_trunc('day'")
  })

  it('达到日上限 → limited', async () => {
    config.x402TenantDailyLimit = 200
    queryMock.mockResolvedValue({ rows: [{ n: 200 }] })

    await expect(checkTenantDailyLimit('tenant-1')).resolves.toEqual({
      limited: true,
      used: 200,
      limit: 200,
    })
  })

  it('limit<=0 视为关闭，不查库', async () => {
    config.x402TenantDailyLimit = 0

    await expect(checkTenantDailyLimit('tenant-1')).resolves.toEqual({
      limited: false,
      used: 0,
      limit: 0,
    })
    expect(queryMock).not.toHaveBeenCalled()
  })
})

describe('countRecentSettlesByPayer', () => {
  it('按窗口 + payer 统计（大小写归一）', async () => {
    config.x402LoopWindowMinutes = 10
    queryMock.mockResolvedValue({ rows: [{ n: 31 }] })

    await expect(countRecentSettlesByPayer('tenant-1', 12, '0xABC')).resolves.toBe(31)
    const [sql, params] = queryMock.mock.calls[0]
    expect(String(sql)).toContain('lower(payer) = lower($3)')
    expect(params).toEqual(['tenant-1', 12, '0xABC', '10'])
  })
})
