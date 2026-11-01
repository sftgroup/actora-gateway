// Actora Gateway — 计划美元定价（services/plan-usd-prices）
// 覆盖：美分↔wei 换算与取整、汇率缺失、入参校验、读写/删除的 SQL 参数。
// DB 全 mock，无网络。
import { describe, it, expect, beforeEach, vi } from 'vitest'

const queryMock = vi.hoisted(() => vi.fn())

vi.mock('../src/lib/db', () => ({ getPool: () => ({ query: queryMock }) }))

import {
  MAX_USD_CENTS,
  clearPlanUsdCents,
  getPlanUsdCents,
  isValidUsdCents,
  listPlanUsdCents,
  setPlanUsdCents,
  usdCentsToWei,
} from '../src/services/plan-usd-prices'

beforeEach(() => {
  queryMock.mockReset()
})

describe('usdCentsToWei', () => {
  it('$10 @ $1/枚 → 10 枚（1e19 wei）', () => {
    expect(usdCentsToWei(1000, 1)).toBe(10n ** 19n)
  })

  it('$9.90 @ $3000/枚 → 0.0033 枚', () => {
    expect(usdCentsToWei(990, 3000)).toBe(3_300_000_000_000_000n)
  })

  it('除不尽时向上取整（不多收，但不能少收）', () => {
    // 1 美分 @ $3 → 0.003333… 枚，向上取整
    expect(usdCentsToWei(1, 3)).toBe(3_333_333_333_333_334n)
  })

  it('0 美分 → 0（免费计划）', () => {
    expect(usdCentsToWei(0, 3000)).toBe(0n)
  })

  it('汇率未配置 / 非法 → null（调用方 503，不猜汇率）', () => {
    expect(usdCentsToWei(1000, 0)).toBeNull()
    expect(usdCentsToWei(1000, -1)).toBeNull()
    expect(usdCentsToWei(1000, Number.NaN)).toBeNull()
  })
})

describe('isValidUsdCents', () => {
  it('接受 0 ~ MAX 的整数', () => {
    expect(isValidUsdCents(0)).toBe(true)
    expect(isValidUsdCents(990)).toBe(true)
    expect(isValidUsdCents(MAX_USD_CENTS)).toBe(true)
  })

  it('拒绝负数 / 小数 / 超上限 / 非数字', () => {
    expect(isValidUsdCents(-1)).toBe(false)
    expect(isValidUsdCents(9.9)).toBe(false)
    expect(isValidUsdCents(MAX_USD_CENTS + 1)).toBe(false)
    expect(isValidUsdCents('990')).toBe(false)
    expect(isValidUsdCents(null)).toBe(false)
  })
})

describe('读写', () => {
  it('getPlanUsdCents：有记录 → 数字；无记录 → null', async () => {
    queryMock.mockResolvedValueOnce({ rows: [{ price_usd_cents: '990' }] })
    expect(await getPlanUsdCents('bsc', 42, 7)).toBe(990)

    queryMock.mockResolvedValueOnce({ rows: [] })
    expect(await getPlanUsdCents('bsc', 42, 8)).toBeNull()
  })

  it('listPlanUsdCents：按 planId 建 Map', async () => {
    queryMock.mockResolvedValueOnce({
      rows: [
        { plan_id: '7', price_usd_cents: 990 },
        { plan_id: '9', price_usd_cents: 2900 },
      ],
    })
    const map = await listPlanUsdCents('central', -5)
    expect(map.get(7)).toBe(990)
    expect(map.get(9)).toBe(2900)
  })

  it('setPlanUsdCents：带 updated_by 落库（UPSERT）', async () => {
    queryMock.mockResolvedValueOnce({ rows: [] })
    await setPlanUsdCents({ chain: 'central', agentId: -5, planId: 3, priceUsdCents: 990, updatedBy: '0xowner' })
    const [sql, params] = queryMock.mock.calls[0]
    expect(sql).toMatch(/ON CONFLICT \(chain, agent_id, plan_id\)/)
    expect(params).toEqual(['central', -5, 3, 990, '0xowner'])
  })

  it('clearPlanUsdCents：删除返回是否命中', async () => {
    queryMock.mockResolvedValueOnce({ rowCount: 1 })
    expect(await clearPlanUsdCents('bsc', 42, 7)).toBe(true)

    queryMock.mockResolvedValueOnce({ rowCount: 0 })
    expect(await clearPlanUsdCents('bsc', 42, 7)).toBe(false)
  })
})
