// ---------------------------------------------------------------------------
// tenant-plan 法币轨（B 端套餐走网关自建 Stripe）
// ---------------------------------------------------------------------------
// 2026-11-01 前该分支返回 410；现在应真实建 Checkout Session，并在
// checkout.session.completed 里 bindTenantPlan（不进 fiat_subscriptions，
// 因为该表以 agent_id 为维度）。
// ---------------------------------------------------------------------------
import { beforeEach, describe, expect, it, vi } from 'vitest'

const resolveCentsMock = vi.hoisted(() => vi.fn())
const bindTenantPlanMock = vi.hoisted(() => vi.fn())
const activateStripeMock = vi.hoisted(() => vi.fn())
const recordPayoutMock = vi.hoisted(() => vi.fn())
const checkoutMock = vi.hoisted(() => vi.fn())
const stripeConfiguredMock = vi.hoisted(() => vi.fn())

vi.mock('../src/services/payments-bridge', () => ({
  paymentsBridge: {
    resolveTenantPlanFiatCents: resolveCentsMock,
    bindTenantPlan: bindTenantPlanMock,
    activateStripeSubscription: activateStripeMock,
    recordFiatPayout: recordPayoutMock,
    findStripeSubscription: vi.fn(),
    extendStripeSubscription: vi.fn(),
    setStripeSubscriptionStatus: vi.fn(),
  },
}))
vi.mock('../src/services/stripe', () => ({
  createCheckoutSession: checkoutMock,
  stripeConfigured: stripeConfiguredMock,
  weiToCents: vi.fn(),
}))
vi.mock('../src/services/payments', () => ({ paymentsService: {} }))
vi.mock('../src/services/payments-a2a-period', () => ({ a2aPeriodService: {} }))
vi.mock('../src/services/x402', () => ({ verifyAndCredit: vi.fn(), x402Available: () => true }))
vi.mock('../src/services/x402-subscription', () => ({ prepareSubscriptionPayment: vi.fn() }))
vi.mock('../src/services/plan-usd-prices', () => ({ getPlanUsdCents: vi.fn() }))
vi.mock('../src/services/payout', () => ({ nativeUsdPrice: vi.fn() }))
vi.mock('../src/lib/db', () => ({ getPool: () => ({ query: vi.fn() }) }))
vi.mock('../src/services/chain-data-reader', () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}))

import { createPaymentIntent, PaymentIntentError } from '../src/services/payment-intents'
import { handleStripeEvent } from '../src/services/fiat-webhook'

const SUBSCRIBER = 'tenant@example.com'

const params = {
  method: 'fiat',
  purpose: 'tenant-plan',
  subscriber: SUBSCRIBER,
  tenantPlanId: 'plan_pro',
  chain: 'bsc' as const,
}

beforeEach(() => {
  vi.clearAllMocks()
  stripeConfiguredMock.mockReturnValue(true)
  resolveCentsMock.mockResolvedValue({ cents: 4900, slug: 'pro' })
  checkoutMock.mockResolvedValue({ sessionId: 'cs_test_9', url: 'https://checkout.stripe.com/c/pay/cs_test_9' })
})

describe('createPaymentIntent — tenant-plan + fiat', () => {
  it('Stripe 未配置 → 503', async () => {
    stripeConfiguredMock.mockReturnValue(false)

    await expect(createPaymentIntent(params)).rejects.toMatchObject({ status: 503 })
  })

  it('套餐不存在/已停用 → 404', async () => {
    resolveCentsMock.mockResolvedValue(null)

    await expect(createPaymentIntent(params)).rejects.toMatchObject({ status: 404 })
  })

  it('低于 Stripe 最低金额 → 422', async () => {
    resolveCentsMock.mockResolvedValue({ cents: 10, slug: 'tiny' })

    await expect(createPaymentIntent(params)).rejects.toMatchObject({ status: 422 })
  })

  it('按服务端套餐价建 Checkout Session（按月，metadata 带 tenant_plan_id）', async () => {
    const result = await createPaymentIntent(params)

    expect(checkoutMock).toHaveBeenCalledWith({
      amountCents: 4900,
      currency: 'usd',
      period: 'month',
      subscriber: SUBSCRIBER,
      purpose: 'tenant-plan',
      tenantPlanId: 'plan_pro',
      productName: 'Actora plan: pro',
      successUrl: undefined,
      cancelUrl: undefined,
    })
    expect(result).toEqual({
      kind: 'fiat',
      purpose: 'tenant-plan',
      paymentId: 'cs_test_9',
      sessionUrl: 'https://checkout.stripe.com/c/pay/cs_test_9',
      sessionId: 'cs_test_9',
    })
  })

  it('非 fiat/chain/x402 的 method → 400', async () => {
    await expect(createPaymentIntent({ ...params, method: 'mpp' })).rejects.toBeInstanceOf(PaymentIntentError)
  })
})

describe('handleStripeEvent — tenant-plan', () => {
  it('checkout.session.completed 只绑定套餐，不写 fiat_subscriptions', async () => {
    await handleStripeEvent({
      type: 'checkout.session.completed',
      object: {
        id: 'cs_test_9',
        subscription: 'sub_123',
        metadata: { purpose: 'tenant-plan', subscriber: SUBSCRIBER, tenant_plan_id: 'plan_pro' },
      },
    } as any)

    expect(bindTenantPlanMock).toHaveBeenCalledWith({
      subscriber: SUBSCRIBER,
      planId: 'plan_pro',
      reference: 'sub_123',
    })
    expect(activateStripeMock).not.toHaveBeenCalled()
    expect(recordPayoutMock).not.toHaveBeenCalled()
  })

  it('缺少 tenant_plan_id → 不绑定也不落订阅（留痕后返回）', async () => {
    await handleStripeEvent({
      type: 'checkout.session.completed',
      object: {
        id: 'cs_test_9',
        subscription: 'sub_123',
        metadata: { purpose: 'tenant-plan', subscriber: SUBSCRIBER },
      },
    } as any)

    expect(bindTenantPlanMock).not.toHaveBeenCalled()
    expect(activateStripeMock).not.toHaveBeenCalled()
  })
})
