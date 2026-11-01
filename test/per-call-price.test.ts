// Actora Gateway — 按次单价解析单测（082：美元美分为权威值）
// 覆盖：per_call + 正数价 → 返回美分；无记录 / 非按次 / 价格为 0 / 非整数 / 读失败 → null；
//       中心化（负 ID）取 chain='central' 的上架行；美分 → USDC 最小单位折算。
import { describe, it, expect, beforeEach, vi } from 'vitest'

const queryMock = vi.hoisted(() => vi.fn())

vi.mock('../src/lib/db', () => ({
  getPool: () => ({ query: queryMock }),
}))

vi.mock('../src/services/chain-data-reader', () => ({
  log: { info: vi.fn(), warn: vi.fn() },
}))

import {
  MAX_PER_CALL_USD_CENTS,
  isValidPerCallUsdCents,
  resolvePerCallUsdCents,
  usdCentsToTokenUnits,
} from '../src/services/per-call-price'

beforeEach(() => {
  queryMock.mockReset()
})

describe('resolvePerCallUsdCents', () => {
  it('命中 per_call 记录 → 返回美分单价', async () => {
    queryMock.mockResolvedValue({ rows: [{ price_usd_cents: 25 }], rowCount: 1 })

    const cents = await resolvePerCallUsdCents(7, 'bsc')

    expect(cents).toBe(25)
    expect(queryMock).toHaveBeenCalledWith(expect.stringContaining("pricing_type = 'per_call'"), ['bsc', 7])
  })

  it('没有上架记录 → null（无全局兜底价）', async () => {
    queryMock.mockResolvedValue({ rows: [], rowCount: 0 })
    expect(await resolvePerCallUsdCents(7, 'base')).toBeNull()
  })

  it('价格为 0 / 空 → null', async () => {
    queryMock.mockResolvedValue({ rows: [{ price_usd_cents: 0 }], rowCount: 1 })
    expect(await resolvePerCallUsdCents(7, 'bsc')).toBeNull()

    queryMock.mockResolvedValue({ rows: [{ price_usd_cents: null }], rowCount: 1 })
    expect(await resolvePerCallUsdCents(7, 'bsc')).toBeNull()
  })

  it('价格不是整数 / 越界 → null', async () => {
    queryMock.mockResolvedValue({ rows: [{ price_usd_cents: '1.5' }], rowCount: 1 })
    expect(await resolvePerCallUsdCents(7, 'bsc')).toBeNull()

    queryMock.mockResolvedValue({ rows: [{ price_usd_cents: MAX_PER_CALL_USD_CENTS + 1 }], rowCount: 1 })
    expect(await resolvePerCallUsdCents(7, 'bsc')).toBeNull()
  })

  it('中心化（负 ID）→ 取 chain=central 的上架行', async () => {
    queryMock.mockResolvedValue({ rows: [{ price_usd_cents: 300 }], rowCount: 1 })
    expect(await resolvePerCallUsdCents(-2, 'bsc')).toBe(300)
    expect(queryMock).toHaveBeenCalledWith(expect.stringContaining('agent_listings'), ['central', -2])
  })

  it('非法 ID（0 / 小数）→ null，且不查库', async () => {
    expect(await resolvePerCallUsdCents(0, 'bsc')).toBeNull()
    expect(await resolvePerCallUsdCents(1.5, 'bsc')).toBeNull()
    expect(queryMock).not.toHaveBeenCalled()
  })

  it('读库失败 → null（不阻塞按次调用）', async () => {
    queryMock.mockRejectedValue(new Error('db down'))
    expect(await resolvePerCallUsdCents(7, 'bsc')).toBeNull()
  })
})

describe('isValidPerCallUsdCents', () => {
  it('接受 1..MAX 的整数美分', () => {
    expect(isValidPerCallUsdCents(1)).toBe(true)
    expect(isValidPerCallUsdCents(MAX_PER_CALL_USD_CENTS)).toBe(true)
  })

  it('拒绝 0 / 负数 / 小数 / 字符串 / 越界', () => {
    expect(isValidPerCallUsdCents(0)).toBe(false)
    expect(isValidPerCallUsdCents(-1)).toBe(false)
    expect(isValidPerCallUsdCents(1.5)).toBe(false)
    expect(isValidPerCallUsdCents('25')).toBe(false)
    expect(isValidPerCallUsdCents(MAX_PER_CALL_USD_CENTS + 1)).toBe(false)
  })
})

describe('usdCentsToTokenUnits', () => {
  it('USDC 6 位链：$0.25 → 250000', () => {
    expect(usdCentsToTokenUnits(25, 6)).toBe(250_000n)
  })

  it('USDC 18 位链（BSC）：$0.25 → 25e16', () => {
    expect(usdCentsToTokenUnits(25, 18)).toBe(250_000_000_000_000_000n)
  })

  it('非法美分 → 0；不支持的精度 → 抛错', () => {
    expect(usdCentsToTokenUnits(0, 6)).toBe(0n)
    expect(() => usdCentsToTokenUnits(25, 1)).toThrow(/decimals/)
  })
})
