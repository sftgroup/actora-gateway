// Actora Gateway — 共享内核金额换算单测（G1：platform/lib/money）
import { describe, it, expect } from 'vitest'

import { usdCentsToTokenUnits } from '../src/platform/lib/money'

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
