// ---------------------------------------------------------------------------
// x402 订阅收款通道装配（prepareSubscriptionPayment）
// ---------------------------------------------------------------------------
// 三种通道：direct+native（直付 payout）、direct+USDC（ERC-20 直付）、
// escrow+native（平台托管金库）。路由不得各自拼校验，装配层负责收款方、
// 金额下限与 verify 绑定；无法装配时必须显式 4xx，禁止回落到平台 collector。
// ---------------------------------------------------------------------------
import { beforeEach, describe, expect, it, vi } from 'vitest'

const payeeMock = vi.hoisted(() => vi.fn())
const escrowMock = vi.hoisted(() => vi.fn())
const usdcMock = vi.hoisted(() => vi.fn())
const centsMock = vi.hoisted(() => vi.fn())
const nativeMock = vi.hoisted(() => vi.fn())
const erc20Mock = vi.hoisted(() => vi.fn())
const escrowVerifyMock = vi.hoisted(() => vi.fn())

vi.mock('../src/services/agent-payout', () => ({ resolveAgentPayee: payeeMock }))
vi.mock('../src/services/plan-usd-prices', () => ({ getPlanUsdCents: centsMock }))
vi.mock('../src/lib/aa-keel', () => ({ keelUsdcFor: usdcMock }))
vi.mock('../src/services/x402', () => ({ verifyEscrowDeposit: escrowVerifyMock }))
vi.mock('../src/services/x402-direct', () => ({
  verifyNativePaymentTo: nativeMock,
  verifyErc20PaymentTo: erc20Mock,
}))
vi.mock('../src/services/chain-config', () => ({ x402EscrowFor: escrowMock }))
vi.mock('../src/services/chain-data-reader', () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}))

import { prepareSubscriptionPayment } from '../src/services/x402-subscription'

const PAYEE = '0x2222222222222222222222222222222222222222'
const ESCROW = '0x8bf8ffee86f1d4a160f0953eb13bedcbf99eaf9e'
const USDC_BSC = '0xusdc000000000000000000000000000000000001'
const USDC_BASE = '0xusdc000000000000000000000000000000000002'
const TX = '0x' + 'ab'.repeat(32)

beforeEach(() => {
  vi.clearAllMocks()
  payeeMock.mockResolvedValue({ payTo: PAYEE, source: 'configured' })
  escrowMock.mockReturnValue(ESCROW)
  usdcMock.mockImplementation((chain: string) =>
    chain === 'base'
      ? { address: USDC_BASE, decimals: 6, symbol: 'USDC' }
      : { address: USDC_BSC, decimals: 18, symbol: 'USDC' },
  )
  centsMock.mockResolvedValue(500)
  nativeMock.mockResolvedValue(1000n)
  erc20Mock.mockResolvedValue(500n)
  escrowVerifyMock.mockResolvedValue(1000n)
})

describe('prepareSubscriptionPayment — 参数校验', () => {
  it('非法 rail → 400 INVALID_RAIL', async () => {
    const result = await prepareSubscriptionPayment({ agentId: 5, planId: 1, chain: 'bsc', rail: 'paypal' })

    expect(result).toMatchObject({ ok: false, status: 400, code: 'INVALID_RAIL' })
  })

  it('escrow 未配置 → 409 ESCROW_NOT_CONFIGURED', async () => {
    escrowMock.mockReturnValue(null)

    const result = await prepareSubscriptionPayment({ agentId: 5, planId: 1, chain: 'bsc', rail: 'escrow' })

    expect(result).toMatchObject({ ok: false, status: 409, code: 'ESCROW_NOT_CONFIGURED' })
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

describe('prepareSubscriptionPayment — escrow + native', () => {
  it('收款方是托管金库，金额下限交给 subscribeX402 校验', async () => {
    const result = await prepareSubscriptionPayment({ agentId: 5, planId: 1, chain: 'bsc', rail: 'escrow' })

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.payment).toMatchObject({ rail: 'escrow', asset: 'native', payee: ESCROW })

    await result.payment.verify(TX, 'bsc')
    expect(escrowVerifyMock).toHaveBeenCalledWith(TX, 'bsc', 0n)
  })
})

describe('prepareSubscriptionPayment — direct + USDC', () => {
  it('sepolia 无 USDC → 409 TOKEN_NOT_CONFIGURED', async () => {
    const result = await prepareSubscriptionPayment({ agentId: 5, planId: 1, chain: 'sepolia', token: 'usdc' })

    expect(result).toMatchObject({ ok: false, status: 409, code: 'TOKEN_NOT_CONFIGURED' })
  })

  it('不支持的非 USDC 代币 → 400 UNSUPPORTED_TOKEN', async () => {
    const result = await prepareSubscriptionPayment({
      agentId: 5,
      planId: 1,
      chain: 'bsc',
      token: '0xdead000000000000000000000000000000000001',
    })

    expect(result).toMatchObject({ ok: false, status: 400, code: 'UNSUPPORTED_TOKEN' })
  })

  it('计划无美元价 → 409 PLAN_USD_PRICE_NOT_CONFIGURED（不猜持币数量）', async () => {
    centsMock.mockResolvedValue(null)

    const result = await prepareSubscriptionPayment({ agentId: 5, planId: 1, chain: 'bsc', token: 'usdc' })

    expect(result).toMatchObject({ ok: false, status: 409, code: 'PLAN_USD_PRICE_NOT_CONFIGURED' })
  })

  it('BSC（18 位）：$5.00 折算为 5e18，verify 绑定代币 + 收款方 + 最少到账', async () => {
    const result = await prepareSubscriptionPayment({ agentId: 5, planId: 1, chain: 'bsc', token: 'usdc' })

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.payment.payee).toBe(PAYEE)
    expect(result.payment.expectedUnits).toBe(5_000_000_000_000_000_000n)
    expect(result.payment.amountDisplay).toBe('$5.00 USDC')

    await result.payment.verify(TX, 'bsc')
    expect(erc20Mock).toHaveBeenCalledWith(TX, 'bsc', USDC_BSC, PAYEE, 5_000_000_000_000_000_000n)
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
