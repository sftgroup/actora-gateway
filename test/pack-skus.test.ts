// Actora Gateway — 额度包目录单测（P2）
// 覆盖：全量/按类型过滤、按 SKU 读取、缓存与失效、脏行跳过。
import { beforeEach, describe, expect, it, vi } from 'vitest'

const queryMock = vi.hoisted(() => vi.fn())

vi.mock('../src/lib/db', () => ({
  getPool: () => ({ query: queryMock }),
}))

import { clearPackSkuCache, getPackSku, listPackSkus } from '../src/services/pack-skus'

const ROWS = [
  { sku: 'pack:settle_500', kind: 'x402_settle', units: '500', price_usd_cents: 900, features: {} },
  { sku: 'pack:tokens_1m', kind: 'tokens', units: '1000000', price_usd_cents: 160, features: {} },
  {
    sku: 'pack:tokens_5m',
    kind: 'tokens',
    units: '5000000',
    price_usd_cents: 800,
    features: { badge: 'popular' },
  },
]

beforeEach(() => {
  clearPackSkuCache()
  queryMock.mockReset()
  queryMock.mockResolvedValue({ rows: ROWS })
})

describe('listPackSkus', () => {
  it('返回全部上架包并保留 units 精度', async () => {
    const skus = await listPackSkus()
    expect(skus.map((s) => s.sku)).toEqual(['pack:settle_500', 'pack:tokens_1m', 'pack:tokens_5m'])
    expect(skus[1].units).toBe(1_000_000n)
    expect(skus[0].priceUsdCents).toBe(900)
  })

  it('按类型过滤', async () => {
    const settle = await listPackSkus('x402_settle')
    expect(settle).toHaveLength(1)
    expect(settle[0].sku).toBe('pack:settle_500')

    const tokens = await listPackSkus('tokens')
    expect(tokens.map((s) => s.sku)).toEqual(['pack:tokens_1m', 'pack:tokens_5m'])
  })
})

describe('getPackSku', () => {
  it('按 SKU 读取并保留 features', async () => {
    const sku = await getPackSku('pack:tokens_5m')
    expect(sku).toMatchObject({ kind: 'tokens', priceUsdCents: 800 })
    expect(sku?.features).toEqual({ badge: 'popular' })
  })

  it('未上架返回 null', async () => {
    expect(await getPackSku('pack:missing')).toBeNull()
  })
})

describe('缓存', () => {
  it('60s 内只查一次库；清空后重新查', async () => {
    await listPackSkus()
    await getPackSku('pack:tokens_1m')
    expect(queryMock).toHaveBeenCalledTimes(1)

    clearPackSkuCache()
    await listPackSkus()
    expect(queryMock).toHaveBeenCalledTimes(2)
  })
})

describe('脏行', () => {
  it('未知 kind / 非法 units / 非法价格均跳过', async () => {
    queryMock.mockResolvedValueOnce({
      rows: [
        ...ROWS,
        { sku: 'pack:bad_kind', kind: 'mpc', units: '1', price_usd_cents: 100, features: {} },
        { sku: 'pack:bad_units', kind: 'tokens', units: '0', price_usd_cents: 100, features: {} },
        { sku: 'pack:bad_price', kind: 'tokens', units: '100', price_usd_cents: 0, features: {} },
      ],
    })

    const skus = await listPackSkus()
    expect(skus.map((s) => s.sku)).toEqual(['pack:settle_500', 'pack:tokens_1m', 'pack:tokens_5m'])
    expect(await getPackSku('pack:bad_kind')).toBeNull()
    expect(await getPackSku('pack:bad_units')).toBeNull()
    expect(await getPackSku('pack:bad_price')).toBeNull()
  })
})
