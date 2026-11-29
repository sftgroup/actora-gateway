// ---------------------------------------------------------------------------
// Actora Gateway — 平台 LLM token 记账 + token 包扣减（P4 消耗侧）
// ---------------------------------------------------------------------------
// 月额度内的用量只累加计数；越过额度线的部分才从 `tenant_credits` 扣减。
// ---------------------------------------------------------------------------
import { beforeEach, describe, expect, it, vi } from 'vitest'

const queryMock = vi.hoisted(() => vi.fn())
const updateQuotaMock = vi.hoisted(() => vi.fn())
const balanceMock = vi.hoisted(() => vi.fn())
const consumeMock = vi.hoisted(() => vi.fn())
const warnMock = vi.hoisted(() => vi.fn())

vi.mock('../src/lib/db', () => ({ getPool: () => ({ query: queryMock }) }))
vi.mock('../src/middleware/rate-limiter', () => ({ updateQuota: updateQuotaMock }))
vi.mock('../src/services/tenant-credits', () => ({
  getCreditBalance: balanceMock,
  consumeCredits: consumeMock,
}))
vi.mock('../src/services/chain-data-reader', () => ({
  log: { info: vi.fn(), warn: warnMock, error: vi.fn() },
}))

import { billPlatformTokens, consumeTokenOverflow, resolveMonthlyLimit } from '../src/services/token-credits'

beforeEach(() => {
  queryMock.mockReset()
  queryMock.mockResolvedValue({ rows: [{ monthly: '1000' }] })
  updateQuotaMock.mockReset()
  updateQuotaMock.mockResolvedValue(500)
  balanceMock.mockReset()
  balanceMock.mockResolvedValue(1_000_000n)
  consumeMock.mockReset()
  consumeMock.mockResolvedValue(true)
  warnMock.mockReset()
})

describe('resolveMonthlyLimit', () => {
  it('读取套餐月额度', async () => {
    await expect(resolveMonthlyLimit('t-1')).resolves.toBe(1000)
  })

  it('无租户行时回落 0', async () => {
    queryMock.mockResolvedValue({ rows: [] })
    await expect(resolveMonthlyLimit('t-1')).resolves.toBe(0)
  })
})

describe('consumeTokenOverflow', () => {
  it('余额充足时精确扣减溢出量', async () => {
    await expect(consumeTokenOverflow('t-1', 300)).resolves.toBe(300)
    expect(consumeMock).toHaveBeenCalledWith('t-1', 'tokens', 300)
  })

  it('余额不足时按可用余额扣并告警', async () => {
    balanceMock.mockResolvedValue(120n)
    await expect(consumeTokenOverflow('t-1', 300)).resolves.toBe(120)
    expect(consumeMock).toHaveBeenCalledWith('t-1', 'tokens', 120)
    expect(warnMock).toHaveBeenCalledWith(expect.stringContaining('shortfall'))
  })

  it('余额为 0 时不调用扣减', async () => {
    balanceMock.mockResolvedValue(0n)
    await expect(consumeTokenOverflow('t-1', 300)).resolves.toBe(0)
    expect(consumeMock).not.toHaveBeenCalled()
    expect(warnMock).toHaveBeenCalledWith(expect.stringContaining('exhausted'))
  })

  it('并发扣减失败（余额已被抢走）返回 0', async () => {
    consumeMock.mockResolvedValue(false)
    await expect(consumeTokenOverflow('t-1', 300)).resolves.toBe(0)
    expect(warnMock).toHaveBeenCalledWith(expect.stringContaining('raced'))
  })

  it('非法溢出量直接忽略', async () => {
    await expect(consumeTokenOverflow('t-1', 0)).resolves.toBe(0)
    await expect(consumeTokenOverflow('t-1', -5)).resolves.toBe(0)
    await expect(consumeTokenOverflow('t-1', 1.5)).resolves.toBe(0)
    expect(consumeMock).not.toHaveBeenCalled()
  })
})

describe('billPlatformTokens', () => {
  it('月额度内：只累加计数，不扣包', async () => {
    updateQuotaMock.mockResolvedValue(500)
    await billPlatformTokens('t-1', 300)
    expect(updateQuotaMock).toHaveBeenCalledWith('t-1', 300)
    expect(consumeMock).not.toHaveBeenCalled()
  })

  it('越过额度线：只扣本次溢出部分', async () => {
    // 扣前 1000（正好满额），本次 300 → 溢出 300
    updateQuotaMock.mockResolvedValue(1300)
    await billPlatformTokens('t-1', 300)
    expect(consumeMock).toHaveBeenCalledWith('t-1', 'tokens', 300)
  })

  it('早已超额：本次用量全部扣包（不超过本次 tokens）', async () => {
    // 扣前 5000，本次 300 → 溢出上限 = tokens
    updateQuotaMock.mockResolvedValue(5300)
    await billPlatformTokens('t-1', 300)
    expect(consumeMock).toHaveBeenCalledWith('t-1', 'tokens', 300)
  })

  it('部分越过额度线：只扣越线的那一段', async () => {
    // 扣前 900，本次 300 → 溢出 200
    updateQuotaMock.mockResolvedValue(1200)
    await billPlatformTokens('t-1', 300)
    expect(consumeMock).toHaveBeenCalledWith('t-1', 'tokens', 200)
  })

  it('Redis 不可用（updateQuota 返回 null）：跳过包扣减', async () => {
    updateQuotaMock.mockResolvedValue(null)
    await billPlatformTokens('t-1', 300)
    expect(queryMock).not.toHaveBeenCalled()
    expect(consumeMock).not.toHaveBeenCalled()
  })

  it('无月额度（limit <= 0）：跳过包扣减', async () => {
    updateQuotaMock.mockResolvedValue(1300)
    queryMock.mockResolvedValue({ rows: [{ monthly: '0' }] })
    await billPlatformTokens('t-1', 300)
    expect(consumeMock).not.toHaveBeenCalled()
  })

  it('非法用量直接忽略', async () => {
    await billPlatformTokens('t-1', 0)
    await billPlatformTokens('t-1', -1)
    expect(updateQuotaMock).not.toHaveBeenCalled()
  })
})
