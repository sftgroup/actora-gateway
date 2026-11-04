// ---------------------------------------------------------------------------
// Actora Gateway — T9-4 定价守卫：tenant-plan 链上轨
// ---------------------------------------------------------------------------
// FIAT_TOKEN_USD_PRICE 未显式配置时，plans.price_monthly(USD) 无法换算成链上
// 金额（缺省 1:1 → $29 收成 29 个原生币）。此时链上/ x402 开通必须拒绝，
// 引导 B 端走银行卡或线下开通。
// ---------------------------------------------------------------------------
import { beforeEach, describe, expect, it, vi } from 'vitest'

const configMock = vi.hoisted(() => ({ fiatTokenUsdPriceConfigured: false }))
const buyTenantPlanMock = vi.hoisted(() => vi.fn())

vi.mock('../src/config', () => ({ config: configMock }))
vi.mock('../src/services/payments', () => ({ paymentsService: {} }))
vi.mock('../src/services/payments-bridge', () => ({
  paymentsBridge: { buyTenantPlan: buyTenantPlanMock },
}))
vi.mock('../src/services/payments-a2a-period', () => ({ a2aPeriodService: {} }))
vi.mock('../src/services/x402', () => ({ verifyAndCredit: vi.fn(), x402Available: () => false }))
vi.mock('../src/services/stripe', () => ({ createCheckoutSession: vi.fn(), stripeConfigured: () => false }))

import { createPaymentIntent, PaymentIntentError } from '../src/services/payment-intents'

const CHAIN_PLAN = {
  method: 'chain' as const,
  subscriber: '0xabc',
  purpose: 'tenant-plan' as const,
  tenantPlanId: '11111111-1111-1111-1111-111111111111',
  txHash: `0x${'1'.repeat(64)}`,
  chain: 'bsc',
}

beforeEach(() => {
  configMock.fiatTokenUsdPriceConfigured = false
  buyTenantPlanMock.mockReset().mockResolvedValue({ tenantId: 't-1', planSlug: 'pro', quotaDaily: '500000' })
})

describe('tenant-plan 链上轨定价守卫', () => {
  it('未配置 FIAT_TOKEN_USD_PRICE → 503，且不发起链上校验', async () => {
    const err = await createPaymentIntent(CHAIN_PLAN).then(() => null, (e) => e as PaymentIntentError)
    expect(err).toBeInstanceOf(PaymentIntentError)
    expect(err!.status).toBe(503)
    expect(err!.message).toMatch(/FIAT_TOKEN_USD_PRICE/)
    expect(buyTenantPlanMock).not.toHaveBeenCalled()
  })

  it('x402 轨同样被拒', async () => {
    const err = await createPaymentIntent({ ...CHAIN_PLAN, method: 'x402' }).then(() => null, (e) => e as PaymentIntentError)
    expect(err!.status).toBe(503)
    expect(buyTenantPlanMock).not.toHaveBeenCalled()
  })

  it('已配置 → 正常校验并绑定套餐', async () => {
    configMock.fiatTokenUsdPriceConfigured = true
    const out = await createPaymentIntent(CHAIN_PLAN)
    expect(buyTenantPlanMock).toHaveBeenCalledTimes(1)
    expect(out).toMatchObject({ kind: 'tenant-plan', planSlug: 'pro' })
  })
})
