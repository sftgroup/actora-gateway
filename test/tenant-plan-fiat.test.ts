// ---------------------------------------------------------------------------
// tenant-plan 法币轨（B 端套餐走平台自建 Stripe）
// ---------------------------------------------------------------------------
// 平台 Stripe 只服务「用平台账户买平台自己的套餐」：checkout.session.completed
// 里 bindTenantPlan（不进 fiat_subscriptions，该表以 agent_id 为维度）。
// Agent 订阅的法币走开发者自备收款链接，不进平台账户。
// ---------------------------------------------------------------------------
import { beforeEach, describe, expect, it, vi } from 'vitest'

const resolveCentsMock = vi.hoisted(() => vi.fn())
const bindTenantPlanMock = vi.hoisted(() => vi.fn())
const checkoutMock = vi.hoisted(() => vi.fn())
const stripeConfiguredMock = vi.hoisted(() => vi.fn())

vi.mock('../src/services/payments-bridge', () => ({
  paymentsBridge: {
    resolveTenantPlanFiatCents: resolveCentsMock,
    bindTenantPlan: bindTenantPlanMock,
  },
}))
vi.mock('../src/services/stripe', () => ({
  createCheckoutSession: checkoutMock,
  stripeConfigured: stripeConfiguredMock,
}))
vi.mock('../src/services/payments', () => ({ paymentsService: {} }))
vi.mock('../src/services/payments-a2a', () => ({ a2aService: {} }))
vi.mock('../src/services/x402', () => ({ verifyAndCredit: vi.fn(), x402Available: () => true }))
vi.mock('../src/services/x402-subscription', () => ({ prepareSubscriptionPayment: vi.fn() }))
vi.mock('../src/lib/db', () => ({ getPool: () => ({ query: vi.fn() }) }))
vi.mock('../src/services/chain-data-reader', () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}))

import { bindPaymentsBridgePort } from '../src/shared/contracts'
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
  bindPaymentsBridgePort({ bindTenantPlan: bindTenantPlanMock })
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
  })
})
