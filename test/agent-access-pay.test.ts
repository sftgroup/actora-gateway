// Actora Gateway — 按次访问边界（订阅制，无 AA）单元测试。
//
// 2026-11-08：session key 自动代扣随 AA 下线。口径收敛为：
//   拥有 / 订阅 → 放行（mode=subscription），不扣费、不代签；
//   未订阅     → 返回 402 载荷（开发者 payout_address + USDC 单价）。
// 覆盖：放行、未定价、未配置 payout、402 报价、USDC 精度换算、中心化 agent。
import { describe, it, expect, vi, beforeEach } from 'vitest'

const resolveAccessMock = vi.hoisted(() => vi.fn())
const resolveAgentPayoutMock = vi.hoisted(() => vi.fn())
const resolvePerCallCentsMock = vi.hoisted(() => vi.fn())
const usdcMock = vi.hoisted(() => vi.fn())

const PRICE_CENTS = 100
const USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913'
const SUB = '0xabc'
const AGENT = 7
const PAYEE = '0xpayee'

vi.mock('../src/config', () => ({
  config: { perCallChain: 'bsc' },
}))

// 单价解析只替换「读副本」部分，美分 → 最小单位的换算用真实实现。
vi.mock('../src/services/x402-per-call-price-rm', () => ({
  getPerCallPriceForPay: resolvePerCallCentsMock,
}))

vi.mock('../src/lib/stablecoins', () => ({ usdcFor: usdcMock }))

vi.mock('../src/services/chain-data-reader', () => ({
  log: { info: vi.fn(), warn: vi.fn() },
}))

import { canAccessAgentOrPay } from '../src/services/agent-access-pay'
import { bindAgentAccessPort, bindAgentPayeePort } from '../src/shared/contracts'

// 收款方来自 agents.payout_address：未配置 → 不生成 402、直接拒绝。
bindAgentPayeePort({ payee: resolveAgentPayoutMock })
bindAgentAccessPort({ canAccess: resolveAccessMock })

beforeEach(() => {
  vi.clearAllMocks()
  resolveAccessMock.mockResolvedValue(false)
  resolvePerCallCentsMock.mockResolvedValue({ ok: true, cents: PRICE_CENTS, priceVersion: 'v1' })
  usdcMock.mockReturnValue({ address: USDC, decimals: 6, symbol: 'USDC' })
  resolveAgentPayoutMock.mockResolvedValue({ payTo: PAYEE, source: 'configured' })
})

describe('canAccessAgentOrPay（订阅制边界）', () => {
  it('放行：拥有/订阅（mode=subscription，不产生 402）', async () => {
    resolveAccessMock.mockResolvedValue(true)

    const res = await canAccessAgentOrPay(SUB, AGENT, { refId: 'task:1' })

    expect(res.allowed).toBe(true)
    expect(res.mode).toBe('subscription')
    expect(res.amountWei).toBe('0')
    expect(res.payment).toBeUndefined()
  })

  it('拒绝：未知订阅者（unknown/空）', async () => {
    const res = await canAccessAgentOrPay('unknown', AGENT)
    expect(res.allowed).toBe(false)
    expect(res.mode).toBe('denied')
  })

  it('拒绝：未设置按次价 → 无全局兜底，不生成 402', async () => {
    resolvePerCallCentsMock.mockResolvedValue({ ok: false, reason: 'missing' })

    const res = await canAccessAgentOrPay(SUB, AGENT, { refId: 'task:noprice' })

    expect(res.allowed).toBe(false)
    expect(res.spendCode).toBe('PER_CALL_PRICE_NOT_CONFIGURED')
    expect(res.payment).toBeUndefined()
  })

  it('拒绝：定价副本 stale / error → 沿用 PER_CALL_PRICE_NOT_CONFIGURED（不生成 402）', async () => {
    for (const reason of ['stale', 'error']) {
      resolvePerCallCentsMock.mockResolvedValue({ ok: false, reason })

      const res = await canAccessAgentOrPay(SUB, AGENT, { refId: `task:${reason}` })

      expect(res.allowed).toBe(false)
      expect(res.spendCode).toBe('PER_CALL_PRICE_NOT_CONFIGURED')
      expect(res.reason).toBe(`Agent #${AGENT} 未设置按次价（需开发者按 USDC 定价）`)
      expect(res.payment).toBeUndefined()
    }
  })

  it('拒绝：未配置 payout_address → 不生成 402（PAYOUT_NOT_CONFIGURED）', async () => {
    resolveAgentPayoutMock.mockResolvedValue(null)

    const res = await canAccessAgentOrPay(SUB, AGENT, { refId: 'task:payout' })

    expect(res.allowed).toBe(false)
    expect(res.mode).toBe('denied')
    expect(res.spendCode).toBe('PAYOUT_NOT_CONFIGURED')
    expect(res.payment).toBeUndefined()
  })

  it('拒绝：未订阅 → 402 报价（SUBSCRIPTION_REQUIRED + USDC 6 位）', async () => {
    const res = await canAccessAgentOrPay(SUB, AGENT, { refId: 'task:2' })

    expect(res.allowed).toBe(false)
    expect(res.insufficient).toBe(true)
    expect(res.spendCode).toBe('SUBSCRIPTION_REQUIRED')
    expect(res.payment).toEqual({
      payTo: PAYEE,
      priceWei: '1000000',
      token: USDC,
      tokenSymbol: 'USDC',
      tokenDecimals: 6,
      priceUsdCents: PRICE_CENTS,
      priceVersion: 'v1',
    })
  })

  it('18 位精度的 USDC 链：$1.00 → 1e18', async () => {
    usdcMock.mockReturnValue({ address: USDC, decimals: 18, symbol: 'USDC' })

    const res = await canAccessAgentOrPay(SUB, AGENT, { refId: 'task:precision' })

    expect(res.payment).toMatchObject({ priceWei: '1000000000000000000', tokenDecimals: 18 })
  })

  it('中心化 Agent（负 ID）同样用开发者定价', async () => {
    resolvePerCallCentsMock.mockResolvedValue({ ok: true, cents: 300, priceVersion: 'v2' })

    const res = await canAccessAgentOrPay(SUB, -2, { refId: 'task:price-3' })

    expect(res.payment).toMatchObject({ priceWei: '3000000', priceUsdCents: 300, priceVersion: 'v2' })
    expect(resolvePerCallCentsMock).toHaveBeenCalledWith('bsc', -2)
  })
})

describe('按次单价来源（开发者定价，美元美分）', () => {
  it('开发者定价 $0.25 → 402 报价按 USDC 6 位折算', async () => {
    resolvePerCallCentsMock.mockResolvedValue({ ok: true, cents: 25, priceVersion: 'v3' })

    const res = await canAccessAgentOrPay(SUB, AGENT, { refId: 'task:price-1' })

    expect(res.spendCode).toBe('SUBSCRIPTION_REQUIRED')
    expect(res.payment).toMatchObject({ priceWei: '250000', priceUsdCents: 25, token: USDC })
  })
})
