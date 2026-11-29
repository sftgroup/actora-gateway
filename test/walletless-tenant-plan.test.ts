// Actora Gateway — 无钱包平台套餐下单单测
// 覆盖：公开套餐列表、邮箱校验、套餐不存在/低于 Stripe 最低价、下单成功时
// 传入的 Checkout 参数（邮箱写进 metadata、成功页指向 /claim）。
import { describe, it, expect, beforeEach, vi } from 'vitest'
import express from 'express'
import request from 'supertest'

const queryMock = vi.hoisted(() => vi.fn())
const resolvePlanMock = vi.hoisted(() => vi.fn())
const ensureTenantMock = vi.hoisted(() => vi.fn())
const createCheckoutMock = vi.hoisted(() => vi.fn())

vi.mock('../src/lib/db', () => ({ getPool: () => ({ query: queryMock }) }))
vi.mock('../src/services/payments', () => ({ paymentsService: {} }))
vi.mock('../src/services/payments-a2a', () => ({ a2aService: {} }))
vi.mock('../src/services/x402', () => ({ x402Available: () => false }))
vi.mock('../src/services/chain-data-reader', () => ({
  log: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
}))
vi.mock('../src/services/chain-config', () => ({
  CHAINS: { bsc: { key: 'bsc' } },
  PAYMENT_CHAINS: ['bsc'],
  normalizeChainIn: (slot: string | undefined, allowed: string[], fallback: string) =>
    slot && allowed.includes(slot) ? slot : slot ? null : fallback,
  x402ChainKey: () => 'bsc',
}))
vi.mock('../src/services/payment-intents', () => {
  class PaymentIntentError extends Error {
    status: number
    constructor(status: number, message: string) {
      super(message)
      this.status = status
    }
  }
  return { PaymentIntentError, createPaymentIntent: vi.fn() }
})
vi.mock('../src/services/payments-bridge', () => ({
  accessComposer: () => ({ order: [] }),
  paymentsBridge: { resolveTenantPlanFiatCents: resolvePlanMock },
}))
vi.mock('../src/services/walletless-identity', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/services/walletless-identity')>()
  return { ...actual, ensureWalletlessTenant: ensureTenantMock }
})
vi.mock('../src/services/stripe', () => ({
  stripeConfigured: () => true,
  stripeWebhookConfigured: () => true,
  verifyWebhookSignature: () => true,
  parseStripeEvent: () => ({ id: '', type: '', object: {} }),
  createCheckoutSession: createCheckoutMock,
}))
vi.mock('../src/services/fiat-webhook', () => ({ handleStripeEvent: vi.fn() }))

import paymentsRouter from '../src/routes/payments'

const app = express()
app.use(express.json())
app.use('/api/v1/payments', paymentsRouter)

const TENANT_PLAN_ID = 4
const ADDRESS = 'stripe:0123456789abcdef0123456789abcdef01234567'

beforeEach(() => {
  queryMock.mockReset()
  resolvePlanMock.mockReset()
  ensureTenantMock.mockReset()
  ensureTenantMock.mockResolvedValue({ tenantId: 'tenant-1', address: ADDRESS })
  createCheckoutMock.mockReset()
  createCheckoutMock.mockResolvedValue({ sessionId: 'cs_1', url: 'https://checkout.stripe.com/c/pay/cs_1' })
})

describe('GET /api/v1/payments/stripe/plans', () => {
  it('返回在售套餐', async () => {
    queryMock.mockResolvedValue({ rows: [{ id: 4, name: 'Pro', slug: 'pro', price_monthly: 2900 }] })

    const res = await request(app).get('/api/v1/payments/stripe/plans')

    expect(res.status).toBe(200)
    expect(res.body.plans).toHaveLength(1)
    expect(String(queryMock.mock.calls[0][0])).toContain('is_active = true')
  })
})

describe('POST /api/v1/payments/stripe/tenant-plan', () => {
  it('邮箱非法 → 400', async () => {
    const res = await request(app)
      .post('/api/v1/payments/stripe/tenant-plan')
      .send({ email: 'not-an-email', tenantPlanId: TENANT_PLAN_ID })

    expect(res.status).toBe(400)
    expect(ensureTenantMock).not.toHaveBeenCalled()
    expect(createCheckoutMock).not.toHaveBeenCalled()
  })

  it('套餐不存在或已下架 → 404', async () => {
    resolvePlanMock.mockResolvedValue(null)

    const res = await request(app)
      .post('/api/v1/payments/stripe/tenant-plan')
      .send({ email: 'buyer@example.com', tenantPlanId: TENANT_PLAN_ID })

    expect(res.status).toBe(404)
    expect(createCheckoutMock).not.toHaveBeenCalled()
  })

  it('低于 Stripe 最低金额 → 422', async () => {
    resolvePlanMock.mockResolvedValue({ cents: 10, slug: 'free' })

    const res = await request(app)
      .post('/api/v1/payments/stripe/tenant-plan')
      .send({ email: 'buyer@example.com', tenantPlanId: TENANT_PLAN_ID })

    expect(res.status).toBe(422)
    expect(createCheckoutMock).not.toHaveBeenCalled()
  })

  it('下单成功 → 返回 Checkout URL，并把邮箱与成功页写进会话', async () => {
    resolvePlanMock.mockResolvedValue({ cents: 2900, slug: 'pro' })

    const res = await request(app)
      .post('/api/v1/payments/stripe/tenant-plan')
      .send({ email: ' Buyer@Example.com ', tenantPlanId: TENANT_PLAN_ID })

    expect(res.status).toBe(200)
    expect(res.body).toEqual({
      sessionId: 'cs_1',
      url: 'https://checkout.stripe.com/c/pay/cs_1',
    })
    expect(ensureTenantMock).toHaveBeenCalledWith('buyer@example.com')
    expect(createCheckoutMock).toHaveBeenCalledWith(
      expect.objectContaining({
        amountCents: 2900,
        currency: 'usd',
        subscriber: ADDRESS,
        purpose: 'tenant-plan',
        tenantPlanId: String(TENANT_PLAN_ID),
        email: 'buyer@example.com',
        successUrl: expect.stringContaining('/claim?session_id={CHECKOUT_SESSION_ID}'),
      })
    )
  })
})
