// Actora Gateway — 渠道归因币种口径单测（迁移 084）
// 覆盖：native 归一、ERC-20 地址小写、非法 token、精度校准；
// 以及「跨币种不能相加」——按 (token, decimals) 分桶求和。
import { describe, it, expect } from 'vitest'
import { normalizeCurrency, sumByCurrency, nativeBucket } from '../src/lib/channel-currency'

const USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913'
const USDC_MIXED_CASE = '0x833589FCd6eDb6E08F4c7C32D4f71b54bdA02913'

describe('normalizeCurrency', () => {
  it('缺省 / native / 零地址 → 原生币（18 位）', () => {
    expect(normalizeCurrency(undefined, undefined)).toEqual({ token: null, decimals: 18 })
    expect(normalizeCurrency('native')).toEqual({ token: null, decimals: 18 })
    expect(normalizeCurrency('0x0000000000000000000000000000000000000000')).toEqual({ token: null, decimals: 18 })
  })

  it('ERC-20 地址统一小写，并保留上报精度', () => {
    expect(normalizeCurrency(USDC_MIXED_CASE, 6)).toEqual({ token: USDC, decimals: 6 })
  })

  it('精度缺失或越界 → null（展示时按最小单位处理）', () => {
    expect(normalizeCurrency(USDC, 'abc')).toEqual({ token: USDC, decimals: null })
    expect(normalizeCurrency(USDC, 99)).toEqual({ token: USDC, decimals: null })
  })

  it('非法地址抛错（路由转 400）', () => {
    expect(() => normalizeCurrency('0x1234')).toThrow(/ERC-20 address/)
  })
})

describe('sumByCurrency', () => {
  it('原生币与 USDC 分桶，不跨币种相加', () => {
    const rows = [
      { token: null, decimals: 18, amount_paid: '1000000000000000000' }, // 1 BNB
      { token: USDC, decimals: 6, amount_paid: '5000000' },              // 5 USDC
      { token: null, decimals: 18, amount_paid: '2000000000000000000' }, // 2 BNB
    ]
    const totals = sumByCurrency(rows, 500)
    expect(totals).toHaveLength(2)

    const native = nativeBucket(totals)
    expect(native.count).toBe(2)
    expect(native.amountPaid).toBe('3000000000000000000')
    expect(native.channelShare).toBe('150000000000000000') // 3 BNB × 5%

    const usdc = totals.find((t) => t.token === USDC)
    expect(usdc).toMatchObject({ count: 1, decimals: 6, amountPaid: '5000000', channelShare: '250000' })
  })

  it('同地址不同精度的记录分成两桶（上报不一致时不会静默合并）', () => {
    const totals = sumByCurrency([
      { token: USDC, decimals: 6, amount_paid: '1000000' },
      { token: USDC, decimals: 18, amount_paid: '1000000' },
    ], 100)
    expect(totals).toHaveLength(2)
  })

  it('空集合 → native 桶全 0', () => {
    expect(nativeBucket(sumByCurrency([], 500))).toEqual({
      token: null, decimals: 18, count: 0, amountPaid: '0', channelShare: '0',
    })
  })
})
