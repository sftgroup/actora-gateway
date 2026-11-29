// Actora Gateway — POST /payments 的 fiat 分支单测
// 口径：Agent 订阅的法币 **不走平台代收**（开发者自备收款链接）→ 恒 409；
//      平台自营套餐（tenant-plan）仍走平台 Stripe：未配置 503 / 计划不存在 404 /
//      低于下限 422 / 成功路径按 plans.price_monthly 折算。
// DB、Stripe、payments-bridge 全 mock，无网络。
import { describe, it, expect, beforeEach, vi } from 'vitest'

const stripeConfiguredMock = vi.hoisted(() => vi.fn())
const createSessionMock = vi.hoisted(() => vi.fn())
const resolveTenantPlanFiatCentsMock = vi.hoisted(() => vi.fn())

vi.mock('../src/services/stripe', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/services/stripe')>()
  return {
    ...actual,
    stripeConfigured: stripeConfiguredMock,
    createCheckoutSession: createSessionMock,
  }
})

vi.mock('../src/services/payments', () => ({ paymentsService: {} }))
vi.mock('../src/services/payments-bridge', () => ({
  paymentsBridge: { resolveTenantPlanFiatCents: resolveTenantPlanFiatCentsMock },
}))
vi.mock('../src/services/payments-a2a', () => ({ a2aService: {} }))
vi.mock('../src/services/x402', () => ({ verifyAndCredit: vi.fn(), x402Available: () => false }))
vi.mock('../src/services/x402-direct', () => ({ verifyNativePaymentTo: vi.fn() }))

// 本文件不绑定 AgentPayeePort：agent-subscription 的 fiat 分支在
// prepareSubscriptionPayment（唯一 payee 调用点）之前就恒 409（平台不代收），
// 链路触达不到端口。若将来有用例让 fiat 走到 x402-subscription，需在此
// bindAgentPayeePort({ payee: ... }) 后再断言。

import { createPaymentIntent, PaymentIntentError } from '../src/services/payment-intents'

const AGENT_SUB = {
  method: 'fiat',
  subscriber: '0xabc',
  purpose: 'agent-subscription',
  agentId: -5,
  planId: 3,
  chain: 'bsc',
}

const TENANT_PLAN = {
  method: 'fiat',
  subscriber: '0xabc',
  purpose: 'tenant-plan',
  tenantPlanId: '11111111-1111-1111-1111-111111111111',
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
  stripeConfiguredMock.mockReset().mockReturnValue(true)
  createSessionMock.mockReset().mockResolvedValue({ sessionId: 'cs_1', url: 'https://checkout.stripe.com/x' })
  resolveTenantPlanFiatCentsMock.mockReset().mockResolvedValue({ cents: 1900, slug: 'pro' })
})

describe('Agent 订阅 + method=fiat → 平台不代收', () => {
  it('恒 409，并指向开发者的收款链接', async () => {
    await expectStatus(() => createPaymentIntent(AGENT_SUB), 409, /payment link/)
  })

  it('不建 Stripe Checkout（即使密钥已配置）', async () => {
    await expectStatus(() => createPaymentIntent(AGENT_SUB), 409)
    expect(createSessionMock).not.toHaveBeenCalled()
  })

  it('链上 agent 同样拒绝（没有「链上才允许」的例外）', async () => {
    await expectStatus(() => createPaymentIntent({ ...AGENT_SUB, agentId: 42 }), 409, /payment link/)
  })
})

describe('平台套餐（tenant-plan）+ method=fiat', () => {
  it('Stripe 未配置 → 503', async () => {
    stripeConfiguredMock.mockReturnValue(false)
    await expectStatus(() => createPaymentIntent(TENANT_PLAN), 503, /STRIPE_SECRET_KEY/)
  })

  it('计划不存在或停用 → 404', async () => {
    resolveTenantPlanFiatCentsMock.mockResolvedValue(null)
    await expectStatus(() => createPaymentIntent(TENANT_PLAN), 404, /not found or inactive/)
  })

  it('低于 Stripe 最小金额 → 422', async () => {
    resolveTenantPlanFiatCentsMock.mockResolvedValue({ cents: 10, slug: 'tiny' })
    await expectStatus(() => createPaymentIntent(TENANT_PLAN), 422, /below Stripe minimum/)
  })

  it('成功：按 plans.price_monthly 建 checkout，purpose=tenant-plan', async () => {
    const result = await createPaymentIntent(TENANT_PLAN)

    expect(result).toMatchObject({ kind: 'fiat', purpose: 'tenant-plan', sessionId: 'cs_1' })
    expect(createSessionMock).toHaveBeenCalledTimes(1)
    expect(createSessionMock.mock.calls[0][0]).toMatchObject({
      amountCents: 1900,
      currency: 'usd',
      period: 'month',
      subscriber: '0xabc',
      purpose: 'tenant-plan',
      tenantPlanId: TENANT_PLAN.tenantPlanId,
    })
  })
})
