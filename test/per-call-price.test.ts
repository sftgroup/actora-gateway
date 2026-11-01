// Actora Gateway — 按次单价解析单测
// 覆盖：per_call + 正数价 → 返回；无记录 / 非按次 / 价格为 0 / 非整数 / 读失败 → null；
//       负 ID（中心化）不查上架表，避免单位混用。
import { describe, it, expect, beforeEach, vi } from 'vitest'

const queryMock = vi.hoisted(() => vi.fn())

vi.mock('../src/lib/db', () => ({
  getPool: () => ({ query: queryMock }),
}))

vi.mock('../src/services/chain-data-reader', () => ({
  log: { info: vi.fn(), warn: vi.fn() },
}))

import { resolvePerCallPriceWei } from '../src/services/per-call-price'

beforeEach(() => {
  queryMock.mockReset()
})

describe('resolvePerCallPriceWei', () => {
  it('命中 per_call 记录 → 返回 wei 单价', async () => {
    queryMock.mockResolvedValue({ rows: [{ price_wei: '2500000000000000' }], rowCount: 1 })

    const price = await resolvePerCallPriceWei(7, 'bsc')

    expect(price).toBe(2500000000000000n)
    expect(queryMock).toHaveBeenCalledWith(expect.stringContaining("pricing_type = 'per_call'"), ['bsc', 7])
  })

  it('没有上架记录 → null（回退全局单价）', async () => {
    queryMock.mockResolvedValue({ rows: [], rowCount: 0 })
    expect(await resolvePerCallPriceWei(7, 'base')).toBeNull()
  })

  it('价格为 0 / 空 → null', async () => {
    queryMock.mockResolvedValue({ rows: [{ price_wei: '0' }], rowCount: 1 })
    expect(await resolvePerCallPriceWei(7, 'bsc')).toBeNull()

    queryMock.mockResolvedValue({ rows: [{ price_wei: null }], rowCount: 1 })
    expect(await resolvePerCallPriceWei(7, 'bsc')).toBeNull()
  })

  it('price_wei 不是整数 → null', async () => {
    queryMock.mockResolvedValue({ rows: [{ price_wei: '1.5' }], rowCount: 1 })
    expect(await resolvePerCallPriceWei(7, 'bsc')).toBeNull()
  })

  it('中心化（负 ID）/ 非法 ID → null，且不查库', async () => {
    expect(await resolvePerCallPriceWei(-2, 'bsc')).toBeNull()
    expect(await resolvePerCallPriceWei(0, 'bsc')).toBeNull()
    expect(await resolvePerCallPriceWei(1.5, 'bsc')).toBeNull()
    expect(queryMock).not.toHaveBeenCalled()
  })

  it('读库失败 → null（不阻塞按次调用）', async () => {
    queryMock.mockRejectedValue(new Error('db down'))
    expect(await resolvePerCallPriceWei(7, 'bsc')).toBeNull()
  })
})
