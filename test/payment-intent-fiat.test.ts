// Actora Gateway — 法币订阅 intent 分支单测
// 覆盖：未配置 503 / 缺参 400 / 计划不存在 404 / 免费计划 409 /
//       低于 Stripe 下限 422 / 汇率缺失 503 / 成功路径（服务端定价，忽略客户端金额）。
// DB、Stripe、链读全 mock，无网络。
import { describe, it, expect, beforeEach, vi } from 'vitest'

const queryMock = vi.hoisted(() => vi.fn())
const stripeConfiguredMock = vi.hoisted(() => vi.fn())
const createSessionMock = vi.hoisted(() => vi.fn())
const getPlanMock = vi.hoisted(() => vi.fn())
const nativeUsdPriceMock = vi.hoisted(() => vi.fn())

vi.mock('../src/lib/db', () => ({ getPool: () => ({ query: queryMock }) }))

vi.mock('../src/services/stripe', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/services/stripe')>()
  return {
    ...actual,
    stripeConfigured: stripeConfiguredMock,
    createCheckoutSession: createSessionMock,
  }
})

vi.mock('../src/services/chain-data-reader', () => ({
  chainDataReader: { getPlan: getPlanMock },
  log: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
}))

vi.mock('../src/services/payout', () => ({ nativeUsdPrice: nativeUsdPriceMock }))
vi.mock('../src/services/payments', () => ({ paymentsService: {} }))
vi.mock('../src/services/payments-bridge', () => ({ paymentsBridge: {} }))
vi.mock('../src/services/payments-a2a-period', () => ({ a2aPeriodService: {} }))
vi.mock('../src/services/x402', () => ({ verifyAndCredit: vi.fn(), x402Available: () => false }))
vi.mock('../src/services/agent-payout', () => ({ resolveAgentPayee: vi.fn() }))
vi.mock('../src/services/x402-direct', () => ({ verifyNativePaymentTo: vi.fn() }))
vi.mock('../src/config', () => ({ config: { fiatTokenUsdPrice: 1 } }))

import { createPaymentIntent, resolveFiatAmountCents, PaymentIntentError } from '../src/services/payment-intents'

const BASE = {
  method: 'fiat',
  subscriber: '0xabc',
  purpose: 'agent-subscription',
  agentId: -5,
  planId: 3,
  chain: 'bsc',
}

async function expectStatus(fn: () => Promise<unknown>, status: number, pattern?: RegExp) {
  const err = await fn().then(
    () => null,
    (e) => e as PaymentIntentError
  )
  expect(err).toBeInstanceOf(PaymentIntentError)
  expect(err!.status).toBe(status)
  if (pattern) expect(err!.message).toMatch(pattern)
}

beforeEach(() => {
  queryMock.mockReset()
  stripeConfiguredMock.mockReset().mockReturnValue(true)
  createSessionMock.mockReset().mockResolvedValue({ sessionId: 'cs_1', url: 'https://checkout.stripe.com/x' })
  getPlanMock.mockReset()
  nativeUsdPriceMock.mockReset().mockReturnValue(1)
})

describe('createPaymentIntent / method=fiat', () => {
  it('Stripe 未配置 → 503', async () => {
    stripeConfiguredMock.mockReturnValue(false)
    await expectStatus(() => createPaymentIntent(BASE), 503, /STRIPE_SECRET_KEY/)
  })

  it('缺 subscriber / agentId / planId → 400', async () => {
    await expectStatus(() => createPaymentIntent({ ...BASE, subscriber: '' }), 400)
    await expectStatus(() => createPaymentIntent({ ...BASE, agentId: undefined }), 400)
    await expectStatus(() => createPaymentIntent({ ...BASE, planId: undefined }), 400)
  })

  it('计划不存在 → 404', async () => {
    queryMock.mockResolvedValue({ rows: [] })
    await expectStatus(() => createPaymentIntent(BASE), 404, /not found/)
  })

  it('免费计划 → 409（不收 0 元卡单）', async () => {
    queryMock.mockResolvedValue({ rows: [{ price_wei: '0' }] })
    await expectStatus(() => createPaymentIntent(BASE), 409, /free/)
  })

  it('低于 Stripe 最小金额 → 422', async () => {
    // $0.10 = 10 分 < 50 分下限
    queryMock.mockResolvedValue({ rows: [{ price_wei: String(10n ** 17n) }] })
    await expectStatus(() => createPaymentIntent(BASE), 422, /below Stripe minimum/)
  })

  it('中心化计划汇率未配置 → 503（不能误报 404）', async () => {
    queryMock.mockResolvedValue({ rows: [{ price_wei: String(10n ** 19n) }] })
    const cfg = (await import('../src/config')).config as { fiatTokenUsdPrice: number }
    cfg.fiatTokenUsdPrice = 0
    try {
      await expectStatus(() => createPaymentIntent(BASE), 503, /FIAT_TOKEN_USD_PRICE/)
    } finally {
      cfg.fiatTokenUsdPrice = 1
    }
  })

  it('成功：$10 计划 → 1000 分，且忽略客户端 amountCents', async () => {
    queryMock.mockResolvedValue({ rows: [{ price_wei: String(10n ** 19n) }] })

    const result = await createPaymentIntent({ ...BASE, amountCents: 1, period: 'month', currency: 'usd' })

    expect(result).toMatchObject({ kind: 'fiat', sessionUrl: 'https://checkout.stripe.com/x', sessionId: 'cs_1' })
    expect(createSessionMock).toHaveBeenCalledTimes(1)
    expect(createSessionMock.mock.calls[0][0]).toMatchObject({
      amountCents: 1000,
      currency: 'usd',
      period: 'month',
      subscriber: '0xabc',
      agentId: -5,
      planId: 3,
      chain: 'bsc',
    })
  })

  it('链上 Agent：按链原生币美元价折算', async () => {
    getPlanMock.mockResolvedValue({ price: 10n ** 18n }) // 1 枚
    nativeUsdPriceMock.mockReturnValue(3000)

    const cents = await resolveFiatAmountCents(42, 7, 'bsc')
    expect(cents).toBe(300000)
  })

  it('链上 Agent 汇率缺失 → 503（不猜汇率）', async () => {
    getPlanMock.mockResolvedValue({ price: 10n ** 18n })
    nativeUsdPriceMock.mockReturnValue(0)

    await expectStatus(() => createPaymentIntent({ ...BASE, agentId: 42 }), 503, /USD price.*not configured/)
  })

  it('链上计划读不到 → 404', async () => {
    getPlanMock.mockRejectedValue(new Error('revert'))
    await expectStatus(() => createPaymentIntent({ ...BASE, agentId: 42 }), 404)
  })
})
