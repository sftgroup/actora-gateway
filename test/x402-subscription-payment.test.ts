// ---------------------------------------------------------------------------
// x402 订阅收款通道装配（prepareSubscriptionPayment / subscriptionAccepts）
// ---------------------------------------------------------------------------
// 收款通道：direct+native（直付 payout）、direct+ERC-20（注册表 roles 含 direct：
// BSC/ETH 的 USDC 与 USDT；Base 只有 USDC）。escrow+native 已随 AA 下线移除。
// 路由不得各自拼校验，装配层负责收款方、金额下限与 verify 绑定；
// 无法装配时必须显式 4xx，禁止回落到平台 collector。
// ---------------------------------------------------------------------------
import { beforeEach, describe, expect, it, vi } from 'vitest'

const payeeMock = vi.hoisted(() => vi.fn())
const assetsMock = vi.hoisted(() => vi.fn())
const centsMock = vi.hoisted(() => vi.fn())
const nativeMock = vi.hoisted(() => vi.fn())
const erc20Mock = vi.hoisted(() => vi.fn())

vi.mock('../src/services/x402-plan-price-rm', () => ({ getPlanPriceForPay: centsMock }))
vi.mock('../src/services/settlement-assets', () => ({ listSettlementAssets: assetsMock }))
vi.mock('../src/services/x402-direct', () => ({
  verifyNativePaymentTo: nativeMock,
  verifyErc20PaymentTo: erc20Mock,
}))
vi.mock('../src/services/chain-data-reader', () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}))

import {
  prepareSubscriptionPayment,
  subscriptionAccepts,
} from '../src/services/x402-subscription'
import { bindAgentPayeePort } from '../src/shared/contracts'

bindAgentPayeePort({ payee: payeeMock })

const PAYEE = '0x2222222222222222222222222222222222222222'
const USDC_BSC = '0x8ac76a51cc950d9822d68b83fe1ad97b32cd580d'
const USDT_BSC = '0x55d398326f99059ff775485246999027b3197955'
const USDC_BASE = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913'
const USDC_ETH = '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48'
const USDT_ETH = '0xdac17f958d2ee523a2206206994597c13d831ec7'
const TX = '0x' + 'ab'.repeat(32)

function asset(chain: string, symbol: string, address: string, decimals: number) {
  return { chain, symbol, address, decimals, minUnits: 0n, roles: ['direct'] }
}

beforeEach(() => {
  vi.clearAllMocks()
  payeeMock.mockResolvedValue({ payTo: PAYEE, source: 'configured' })
  assetsMock.mockImplementation(async (chain: string) => {
    if (chain === 'bsc') {
      return [asset('bsc', 'USDC', USDC_BSC, 18), asset('bsc', 'USDT', USDT_BSC, 18)]
    }
    if (chain === 'ethereum') {
      return [asset('ethereum', 'USDC', USDC_ETH, 6), asset('ethereum', 'USDT', USDT_ETH, 6)]
    }
    if (chain === 'base') {
      return [asset('base', 'USDC', USDC_BASE, 6)]
    }
    return []
  })
  centsMock.mockResolvedValue({ ok: true, cents: 500, priceVersion: '1700000000000000' })
  nativeMock.mockResolvedValue(1000n)
  erc20Mock.mockResolvedValue(500n)
})

describe('prepareSubscriptionPayment — 参数校验', () => {
  it('非法 rail → 400 INVALID_RAIL', async () => {
    const result = await prepareSubscriptionPayment({ agentId: 5, planId: 1, chain: 'bsc', rail: 'paypal' })

    expect(result).toMatchObject({ ok: false, status: 400, code: 'INVALID_RAIL' })
  })

  it('escrow 已下线 → 400 INVALID_RAIL', async () => {
    const result = await prepareSubscriptionPayment({ agentId: 5, planId: 1, chain: 'bsc', rail: 'escrow' })

    expect(result).toMatchObject({ ok: false, status: 400, code: 'INVALID_RAIL' })
  })

  it('agent 未配置收款地址 → 409 PAYOUT_NOT_CONFIGURED（不回落 collector）', async () => {
    payeeMock.mockResolvedValue(null)

    const result = await prepareSubscriptionPayment({ agentId: 5, planId: 1, chain: 'bsc' })

    expect(result).toMatchObject({ ok: false, status: 409, code: 'PAYOUT_NOT_CONFIGURED' })
  })
})

describe('prepareSubscriptionPayment — direct + native', () => {
  it('收款方是 agent payout，verify 只校验打到该地址的交易', async () => {
    const result = await prepareSubscriptionPayment({ agentId: 5, planId: 1, chain: 'bsc' })

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.payment).toMatchObject({ rail: 'direct', asset: 'native', payee: PAYEE })

    await result.payment.verify(TX, 'bsc')
    expect(nativeMock).toHaveBeenCalledWith(TX, 'bsc', PAYEE)
  })
})

describe('prepareSubscriptionPayment — direct + ERC-20', () => {
  it('sepolia 无注册资产 → 409 TOKEN_NOT_CONFIGURED', async () => {
    const result = await prepareSubscriptionPayment({ agentId: 5, planId: 1, chain: 'sepolia', token: 'usdc' })

    expect(result).toMatchObject({ ok: false, status: 409, code: 'TOKEN_NOT_CONFIGURED' })
  })

  it('未注册代币 → 400 UNSUPPORTED_TOKEN（回显可用资产）', async () => {
    const result = await prepareSubscriptionPayment({
      agentId: 5,
      planId: 1,
      chain: 'bsc',
      token: '0xdead000000000000000000000000000000000001',
    })

    expect(result).toMatchObject({ ok: false, status: 400, code: 'UNSUPPORTED_TOKEN' })
    if (result.ok) return
    expect(result.message).toContain('USDC | USDT')
  })

  it('Base 只做 USDC，USDT → 400 UNSUPPORTED_TOKEN', async () => {
    const result = await prepareSubscriptionPayment({ agentId: 5, planId: 1, chain: 'base', token: 'USDT' })

    expect(result).toMatchObject({ ok: false, status: 400, code: 'UNSUPPORTED_TOKEN' })
  })

  it('计划无美元价 → 409 PLAN_USD_PRICE_NOT_CONFIGURED（不猜持币数量）', async () => {
    centsMock.mockResolvedValue({ ok: false, reason: 'missing' })

    const result = await prepareSubscriptionPayment({ agentId: 5, planId: 1, chain: 'bsc', token: 'usdc' })

    expect(result).toMatchObject({ ok: false, status: 409, code: 'PLAN_USD_PRICE_NOT_CONFIGURED' })
  })

  it('副本 stale / error → 503 PLAN_PRICE_UNAVAILABLE，且不装配 verify', async () => {
    for (const reason of ['stale', 'error']) {
      centsMock.mockResolvedValue({ ok: false, reason })

      const result = await prepareSubscriptionPayment({ agentId: 5, planId: 1, chain: 'bsc', token: 'usdc' })

      expect(result).toMatchObject({
        ok: false,
        status: 503,
        code: 'PLAN_PRICE_UNAVAILABLE',
        message: '定价副本暂不可用，请重试',
      })
      expect(result.ok).toBe(false)
    }
    expect(erc20Mock).not.toHaveBeenCalled()
    expect(nativeMock).not.toHaveBeenCalled()
  })

  it('BSC（18 位）：$5.00 折算为 5e18，verify 绑定代币 + 收款方 + 最少到账', async () => {
    const result = await prepareSubscriptionPayment({ agentId: 5, planId: 1, chain: 'bsc', token: 'usdc' })

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.payment.payee).toBe(PAYEE)
    expect(result.payment.expectedUnits).toBe(5_000_000_000_000_000_000n)
    expect(result.payment.amountDisplay).toBe('$5.00 USDC')
    expect(result.payment.priceVersion).toBe('1700000000000000')

    await result.payment.verify(TX, 'bsc')
    expect(erc20Mock).toHaveBeenCalledWith(TX, 'bsc', USDC_BSC, PAYEE, 5_000_000_000_000_000_000n)
  })

  it('BSC USDT（18 位）：按符号识别，金额同为 5e18', async () => {
    const result = await prepareSubscriptionPayment({ agentId: 5, planId: 1, chain: 'bsc', token: 'usdt' })

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.payment.asset).toBe('usdt')
    expect(result.payment.expectedUnits).toBe(5_000_000_000_000_000_000n)
    expect(result.payment.amountDisplay).toBe('$5.00 USDT')

    await result.payment.verify(TX, 'bsc')
    expect(erc20Mock).toHaveBeenCalledWith(TX, 'bsc', USDT_BSC, PAYEE, 5_000_000_000_000_000_000n)
  })

  it('ETH USDT（6 位）：按地址识别，$5.00 折算为 5_000_000', async () => {
    const result = await prepareSubscriptionPayment({
      agentId: 5,
      planId: 1,
      chain: 'ethereum',
      token: USDT_ETH,
    })

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.payment.asset).toBe('usdt')
    expect(result.payment.expectedUnits).toBe(5_000_000n)
  })

  it('Base（6 位）：$5.00 折算为 5_000_000，并按地址识别 USDC', async () => {
    const result = await prepareSubscriptionPayment({ agentId: 5, planId: 1, chain: 'base', token: USDC_BASE })

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.payment.asset).toBe('usdc')
    expect(result.payment.expectedUnits).toBe(5_000_000n)
  })

  it('中心化 agent（负 ID）按 central 价目表读美元价', async () => {
    await prepareSubscriptionPayment({ agentId: -2, planId: 1, chain: 'bsc', token: 'usdc' })

    expect(centsMock).toHaveBeenCalledWith('central', -2, 1)
  })
})

describe('subscriptionAccepts', () => {
  it('BSC 返回 USDC + USDT，金额按各自精度折算', async () => {
    const accepts = await subscriptionAccepts('bsc', 500)

    expect(accepts).toEqual([
      { asset: 'usdc', token: USDC_BSC, decimals: 18, amount: '5000000000000000000', amountDisplay: '$5.00 USDC' },
      { asset: 'usdt', token: USDT_BSC, decimals: 18, amount: '5000000000000000000', amountDisplay: '$5.00 USDT' },
    ])
  })

  it('ETH 精度 6：USDC/USDT 金额为 5_000_000', async () => {
    const accepts = await subscriptionAccepts('ethereum', 500)

    expect(accepts.map((item) => item.amount)).toEqual(['5000000', '5000000'])
  })

  it('Base 只回 USDC；未定价回空数组', async () => {
    expect((await subscriptionAccepts('base', 500)).map((item) => item.asset)).toEqual(['usdc'])
    expect(await subscriptionAccepts('bsc', null)).toEqual([])
  })
})
