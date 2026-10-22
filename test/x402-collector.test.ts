// P6.1 逐链 x402 收款配置解析：成组才开通、缺省链可回退顶层、其它链缺配 → null(409)。
import { beforeEach, describe, expect, it, vi } from 'vitest'

const cfg = vi.hoisted(() => ({
  x402Chain: 'bsc',
  x402PayTo: '',
  x402PriceWei: '5000000000000000',
  x402PayToBsc: '',
  x402PriceWeiBsc: '',
  x402MaxAmountWeiBsc: '',
  x402PayToEthereum: '',
  x402PriceWeiEthereum: '',
  x402MaxAmountWeiEthereum: '',
  x402PayToBase: '',
  x402PriceWeiBase: '',
  x402MaxAmountWeiBase: '',
}))

vi.mock('../src/config', () => ({ config: cfg }))

import { x402CollectorFor } from '../src/services/chain-config'

const PAY_TO = '0x1111111111111111111111111111111111111111'
const PRICE = '5000000000000000'

beforeEach(() => {
  cfg.x402Chain = 'bsc'
  cfg.x402PayTo = ''
  cfg.x402PriceWei = PRICE
  cfg.x402PayToBsc = ''
  cfg.x402PriceWeiBsc = ''
  cfg.x402MaxAmountWeiBsc = ''
  cfg.x402PayToEthereum = ''
  cfg.x402PriceWeiEthereum = ''
  cfg.x402MaxAmountWeiEthereum = ''
  cfg.x402PayToBase = ''
  cfg.x402PriceWeiBase = ''
  cfg.x402MaxAmountWeiBase = ''
})

describe('x402CollectorFor', () => {
  it('逐链显式配置优先（缺省链也走 per-chain）', () => {
    cfg.x402PayToBsc = PAY_TO
    cfg.x402PriceWeiBsc = PRICE
    expect(x402CollectorFor('bsc')).toEqual({
      payTo: PAY_TO,
      priceWei: PRICE,
      maxAmountWei: '',
      source: 'per-chain',
    })
  })

  it('缺省链未配逐链值 → 回退顶层 X402_PAY_TO / X402_PRICE_WEI', () => {
    cfg.x402PayTo = PAY_TO
    expect(x402CollectorFor('bsc')).toMatchObject({ payTo: PAY_TO, priceWei: PRICE, source: 'default' })
  })

  it('非缺省链缺配 → null（调用方必须 409，不得用默认链收款人顶替）', () => {
    cfg.x402PayTo = PAY_TO
    cfg.x402PayToBsc = PAY_TO
    cfg.x402PriceWeiBsc = PRICE
    expect(x402CollectorFor('ethereum')).toBeNull()
    expect(x402CollectorFor('base')).toBeNull()
  })

  it('PAY_TO / PRICE_WEI 只配一半视为未开通', () => {
    cfg.x402PayToEthereum = PAY_TO
    expect(x402CollectorFor('ethereum')).toBeNull()
    cfg.x402PayToEthereum = ''
    cfg.x402PriceWeiEthereum = PRICE
    expect(x402CollectorFor('ethereum')).toBeNull()
  })

  it('PRICE_WEI 必须是纯十进制且 > 0（0x / 1e15 / 0 均判为未配置）', () => {
    cfg.x402PayToEthereum = PAY_TO
    for (const bad of ['0x123', '1e15', '1.5', '0', '']) {
      cfg.x402PriceWeiEthereum = bad
      expect(x402CollectorFor('ethereum')).toBeNull()
    }
    cfg.x402PriceWeiEthereum = PRICE
    expect(x402CollectorFor('ethereum')).toMatchObject({ source: 'per-chain' })
  })

  it('maxAmountWei 原样透传（upto 上限）', () => {
    cfg.x402PayToBase = PAY_TO
    cfg.x402PriceWeiBase = PRICE
    cfg.x402MaxAmountWeiBase = '50000000000000000'
    expect(x402CollectorFor('base')).toMatchObject({ maxAmountWei: '50000000000000000' })
  })
})
