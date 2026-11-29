// ---------------------------------------------------------------------------
// Actora Gateway — 平台套餐订单路由单测（P5）
// 覆盖：/payments/assets、/plan-orders 公开下单 + 核销发码、/intents purpose=plan。
// 业务服务全部 mock，不碰 DB / 网络。
// ---------------------------------------------------------------------------
import { describe, it, expect, beforeEach, vi } from 'vitest'
import express from 'express'
import request from 'supertest'

const createPlanOrderMock = vi.hoisted(() => vi.fn())
const confirmPlanOrderMock = vi.hoisted(() => vi.fn())
const getPlanOrderMock = vi.hoisted(() => vi.fn())
const createPackOrderMock = vi.hoisted(() => vi.fn())
const confirmPackOrderMock = vi.hoisted(() => vi.fn())
const getPackOrderMock = vi.hoisted(() => vi.fn())
const getPlatformOrderViewMock = vi.hoisted(() => vi.fn())
const getOrderTenantIdMock = vi.hoisted(() => vi.fn())
const listAssetsMock = vi.hoisted(() => vi.fn())
const ensureWalletlessMock = vi.hoisted(() => vi.fn())
const findEmailMock = vi.hoisted(() => vi.fn())
const createClaimMock = vi.hoisted(() => vi.fn())

const PlatformOrderError = vi.hoisted(() => {
  class PlatformOrderError extends Error {
    status: number
    constructor(status: number, message: string) {
      super(message)
      this.name = 'PlatformOrderError'
      this.status = status
    }
  }
  return PlatformOrderError
})

vi.mock('../src/lib/db', () => ({ getPool: () => ({ query: vi.fn() }) }))
vi.mock('../src/services/payments', () => ({ paymentsService: {} }))
vi.mock('../src/services/payments-a2a', () => ({ a2aService: {} }))
vi.mock('../src/services/x402', () => ({ x402Available: () => false, verifyAndCredit: vi.fn() }))
vi.mock('../src/services/payments-bridge', () => ({
  accessComposer: () => ({ order: [] }),
  paymentsBridge: {},
}))
vi.mock('../src/services/chain-data-reader', () => ({
  log: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
}))
vi.mock('../src/services/chain-config', () => ({
  CHAINS: { bsc: { key: 'bsc', chainId: 56 } },
  PAYMENT_CHAINS: ['base', 'bsc', 'ethereum'],
  normalizeChainIn: (slot: string | undefined, allowed: string[], fallback: string) =>
    slot && allowed.includes(slot) ? slot : slot ? null : fallback,
  x402ChainKey: () => 'bsc',
}))
vi.mock('../src/services/payment-intents', () => {
  class PaymentIntentError extends Error {
    status: number
    constructor(status: number, message: string) {
      super(message)
      this.name = 'PaymentIntentError'
      this.status = status
    }
  }
  return { PaymentIntentError, createPaymentIntent: vi.fn() }
})
vi.mock('../src/services/stripe', () => ({
  stripeConfigured: () => false,
  stripeWebhookConfigured: () => false,
  verifyWebhookSignature: () => false,
  parseStripeEvent: () => ({ id: '', type: '', object: {} }),
  createCheckoutSession: vi.fn(),
}))
vi.mock('../src/services/fiat-webhook', () => ({ handleStripeEvent: vi.fn() }))
vi.mock('../src/services/pack-orders', () => ({
  createPackOrder: createPackOrderMock,
  confirmPackOrder: confirmPackOrderMock,
  getPackOrder: getPackOrderMock,
}))
vi.mock('../src/services/platform-orders', () => ({
  PlatformOrderError,
  getPlatformOrderView: getPlatformOrderViewMock,
  getOrderTenantId: getOrderTenantIdMock,
}))
vi.mock('../src/services/plan-orders', () => ({
  createPlanOrder: createPlanOrderMock,
  confirmPlanOrder: confirmPlanOrderMock,
  getPlanOrder: getPlanOrderMock,
}))
vi.mock('../src/services/settlement-assets', () => ({ listSettlementAssets: listAssetsMock }))
vi.mock('../src/services/walletless-identity', () => ({
  ensureWalletlessTenant: ensureWalletlessMock,
  findEmailByTenantId: findEmailMock,
  normalizeEmail: (raw: unknown) => {
    const value = typeof raw === 'string' ? raw.trim().toLowerCase() : ''
    return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value) ? value : null
  },
}))
vi.mock('../src/services/claim-codes', () => ({ createClaim: createClaimMock }))
vi.mock('../src/middleware/auth', () => ({
  apiKeyAuth: (_req: any, _res: any, next: () => void) => next(),
  authMiddleware: (req: any, _res: any, next: () => void) => {
    req.tenant = { id: 'tenant-1' }
    next()
  },
}))

import { DepositAddressError } from '../src/services/deposit-addresses'
import { bindClaimCodesPort } from '../src/shared/contracts'
import paymentsRouter from '../src/routes/payments'

const app = express()
app.use(express.json())
app.use('/api/v1/payments', paymentsRouter)

const PLAN_ID = '11111111-1111-1111-1111-111111111111'

const ORDER = {
  intentId: `plan-${'a'.repeat(36)}`,
  purpose: 'plan',
  planId: PLAN_ID,
  planSlug: 'pro',
  priceUsdCents: 2900,
  chain: 'base',
  asset: { symbol: 'USDC', address: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913', decimals: 6, amount: '29000000' },
  payTo: '0x1111111111111111111111111111111111111111',
  expiresAt: '2026-11-12T01:00:00.000Z',
}

const PAID = {
  intentId: ORDER.intentId,
  status: 'paid',
  planId: PLAN_ID,
  planSlug: 'pro',
  tenantId: 'tenant-1',
  payer: '0x2222222222222222222222222222222222222222',
  paidTx: `0x${'ab'.repeat(32)}`,
  paidAt: '2026-11-12T00:10:00.000Z',
  newlyPaid: true,
}

const PACK_ORDER = {
  intentId: `pack-${'c'.repeat(36)}`,
  purpose: 'pack',
  sku: 'x402_500',
  kind: 'x402_settle',
  units: '500',
  priceUsdCents: 300,
  chain: 'bsc',
  asset: { symbol: 'USDT', address: '0x55d398326f99059ff775485246999027b3197955', decimals: 18, amount: '3000000000000000000' },
  payTo: '0x1111111111111111111111111111111111111111',
  expiresAt: '2026-11-12T01:00:00.000Z',
}

const PACK_PAID = {
  intentId: PACK_ORDER.intentId,
  status: 'paid',
  sku: PACK_ORDER.sku,
  kind: 'x402_settle',
  units: '500',
  tenantId: 'tenant-1',
  payer: '0x2222222222222222222222222222222222222222',
  paidTx: `0x${'cd'.repeat(32)}`,
  paidAt: '2026-11-12T00:10:00.000Z',
  newlyPaid: true,
}

beforeEach(() => {
  vi.clearAllMocks()
  createPlanOrderMock.mockResolvedValue(ORDER)
  confirmPlanOrderMock.mockResolvedValue(PAID)
  getPlanOrderMock.mockResolvedValue({ ...ORDER, status: 'created', paidTx: null, paidAt: null, createdAt: '2026-11-12T00:00:00.000Z' })
  createPackOrderMock.mockResolvedValue(PACK_ORDER)
  confirmPackOrderMock.mockResolvedValue(PACK_PAID)
  getPackOrderMock.mockResolvedValue({ ...PACK_ORDER, status: 'created', paidTx: null, paidAt: null, createdAt: '2026-11-12T00:00:00.000Z' })
  getPlatformOrderViewMock.mockResolvedValue(null)
  getOrderTenantIdMock.mockResolvedValue('tenant-1')
  listAssetsMock.mockResolvedValue([
    {
      chain: 'bsc',
      symbol: 'USDT',
      address: '0x55d398326f99059ff775485246999027b3197955',
      decimals: 18,
      minUnits: 0n,
      roles: ['direct', 'plan', 'pack'],
    },
  ])
  ensureWalletlessMock.mockResolvedValue({ tenantId: 'tenant-1', address: 'stripe:abc' })
  findEmailMock.mockResolvedValue('buyer@example.com')
  createClaimMock.mockResolvedValue({ code: 'claim_x', claimUrl: 'https://actora.codes/claim?code=claim_x' })
  bindClaimCodesPort({
    createClaim: createClaimMock,
    consumeBySession: vi.fn(),
    consumeByCode: vi.fn(),
  })
})

describe('GET /api/v1/payments/assets', () => {
  it('缺少 / 非法 chain → 400', async () => {
    expect((await request(app).get('/api/v1/payments/assets')).status).toBe(400)
    expect((await request(app).get('/api/v1/payments/assets?chain=solana')).status).toBe(400)
  })

  it('返回该链资产（含精度与角色）', async () => {
    const res = await request(app).get('/api/v1/payments/assets?chain=bsc')
    expect(res.status).toBe(200)
    expect(res.body.chain).toBe('bsc')
    expect(res.body.assets[0]).toEqual({
      symbol: 'USDT',
      address: '0x55d398326f99059ff775485246999027b3197955',
      decimals: 18,
      minUnits: '0',
      roles: ['direct', 'plan', 'pack'],
    })
  })
})

describe('POST /api/v1/payments/plan-orders', () => {
  it('邮箱非法 → 400，不建租户', async () => {
    const res = await request(app).post('/api/v1/payments/plan-orders').send({ planId: PLAN_ID })
    expect(res.status).toBe(400)
    expect(ensureWalletlessMock).not.toHaveBeenCalled()
  })

  it('缺 planId → 400', async () => {
    const res = await request(app).post('/api/v1/payments/plan-orders').send({ email: 'a@b.co' })
    expect(res.status).toBe(400)
  })

  it('按邮箱复用无钱包租户并创建订单 → 201', async () => {
    const res = await request(app)
      .post('/api/v1/payments/plan-orders')
      .send({ email: 'Buyer@Example.com', planId: PLAN_ID, chain: 'base' })

    expect(res.status).toBe(201)
    expect(res.body.intentId).toBe(ORDER.intentId)
    expect(ensureWalletlessMock).toHaveBeenCalledWith('buyer@example.com')
    expect(createPlanOrderMock).toHaveBeenCalledWith({
      tenantId: 'tenant-1',
      planId: PLAN_ID,
      chain: 'base',
      symbol: undefined,
      depositAddress: true,
    })
  })

  it('套餐不可售 → 透传业务状态码', async () => {
    createPlanOrderMock.mockRejectedValue(new PlatformOrderError(409, 'asset USDT is not available'))
    const res = await request(app)
      .post('/api/v1/payments/plan-orders')
      .send({ email: 'a@b.co', planId: PLAN_ID })
    expect(res.status).toBe(409)
    expect(res.body.error).toContain('not available')
  })

  it('订单专属地址分配失败 → 503（订单保持 created，可重试）', async () => {
    createPlanOrderMock.mockRejectedValue(
      new DepositAddressError(503, 'deposit address provider is not configured'),
    )
    const res = await request(app)
      .post('/api/v1/payments/plan-orders')
      .send({ email: 'a@b.co', planId: PLAN_ID })
    expect(res.status).toBe(503)
  })
})

describe('GET /api/v1/payments/plan-orders/:id', () => {
  it('返回公开订单状态', async () => {
    const res = await request(app).get(`/api/v1/payments/plan-orders/${ORDER.intentId}`)
    expect(res.status).toBe(200)
    expect(res.body.status).toBe('created')
    expect(getPlanOrderMock).toHaveBeenCalledWith(ORDER.intentId)
  })

  it('不存在 → 404', async () => {
    getPlanOrderMock.mockResolvedValue(null)
    const res = await request(app).get('/api/v1/payments/plan-orders/plan-nope')
    expect(res.status).toBe(404)
  })

  it('已核销 → 轮询响应补发幂等领取链接', async () => {
    getPlanOrderMock.mockResolvedValue({
      ...ORDER,
      status: 'paid',
      paidTx: PAID.paidTx,
      paidAt: PAID.paidAt,
      createdAt: '2026-11-12T00:00:00.000Z',
    })
    const res = await request(app).get(`/api/v1/payments/plan-orders/${ORDER.intentId}`)

    expect(res.status).toBe(200)
    expect(res.body.claimUrl).toBe('https://actora.codes/claim?code=claim_x')
    expect(createClaimMock).toHaveBeenCalledWith({
      tenantId: 'tenant-1',
      email: 'buyer@example.com',
      purpose: 'tenant-plan',
      sessionId: ORDER.intentId,
    })
  })
})

describe('POST /api/v1/payments/plan-orders/:id/confirm', () => {
  it('首次核销 → 发一次性领取码', async () => {
    const res = await request(app)
      .post(`/api/v1/payments/plan-orders/${ORDER.intentId}/confirm`)
      .send({ txHash: PAID.paidTx })

    expect(res.status).toBe(200)
    expect(res.body.newlyPaid).toBe(true)
    expect(res.body.claimUrl).toBe('https://actora.codes/claim?code=claim_x')
    expect(createClaimMock).toHaveBeenCalledWith({
      tenantId: 'tenant-1',
      email: 'buyer@example.com',
      purpose: 'tenant-plan',
      sessionId: ORDER.intentId,
    })
  })

  it('重复核销（幂等）→ 不再发新码', async () => {
    confirmPlanOrderMock.mockResolvedValue({ ...PAID, newlyPaid: false })
    const res = await request(app)
      .post(`/api/v1/payments/plan-orders/${ORDER.intentId}/confirm`)
      .send({ txHash: PAID.paidTx })

    expect(res.status).toBe(200)
    expect(res.body.claimUrl).toBeNull()
    expect(createClaimMock).not.toHaveBeenCalled()
  })

  it('缺 txHash → 400', async () => {
    const res = await request(app)
      .post(`/api/v1/payments/plan-orders/${ORDER.intentId}/confirm`)
      .send({})
    expect(res.status).toBe(400)
    expect(confirmPlanOrderMock).not.toHaveBeenCalled()
  })

  it('链上校验失败 → 422', async () => {
    confirmPlanOrderMock.mockRejectedValue(new PlatformOrderError(422, 'transaction is not a valid payment'))
    const res = await request(app)
      .post(`/api/v1/payments/plan-orders/${ORDER.intentId}/confirm`)
      .send({ txHash: PAID.paidTx })
    expect(res.status).toBe(422)
    expect(createClaimMock).not.toHaveBeenCalled()
  })
})

describe('POST /api/v1/payments/pack-orders（公开买包）', () => {
  it('邮箱非法 → 400，不建租户', async () => {
    const res = await request(app).post('/api/v1/payments/pack-orders').send({ sku: PACK_ORDER.sku })
    expect(res.status).toBe(400)
    expect(ensureWalletlessMock).not.toHaveBeenCalled()
  })

  it('缺 sku → 400', async () => {
    const res = await request(app).post('/api/v1/payments/pack-orders').send({ email: 'a@b.co' })
    expect(res.status).toBe(400)
  })

  it('按邮箱复用无钱包租户并创建买包订单 → 201', async () => {
    const res = await request(app)
      .post('/api/v1/payments/pack-orders')
      .send({ email: 'Buyer@Example.com', sku: PACK_ORDER.sku, chain: 'bsc', symbol: 'USDT' })

    expect(res.status).toBe(201)
    expect(res.body.intentId).toBe(PACK_ORDER.intentId)
    expect(ensureWalletlessMock).toHaveBeenCalledWith('buyer@example.com')
    expect(createPackOrderMock).toHaveBeenCalledWith({
      tenantId: 'tenant-1',
      sku: PACK_ORDER.sku,
      chain: 'bsc',
      symbol: 'USDT',
      depositAddress: true,
    })
  })
})

describe('GET /api/v1/payments/pack-orders/:id', () => {
  it('返回公开订单状态', async () => {
    const res = await request(app).get(`/api/v1/payments/pack-orders/${PACK_ORDER.intentId}`)
    expect(res.status).toBe(200)
    expect(res.body.status).toBe('created')
    expect(getPackOrderMock).toHaveBeenCalledWith(PACK_ORDER.intentId)
  })

  it('不存在 → 404', async () => {
    getPackOrderMock.mockResolvedValue(null)
    const res = await request(app).get('/api/v1/payments/pack-orders/pack-nope')
    expect(res.status).toBe(404)
  })

  it('已核销 → 轮询响应补发幂等领取链接（purpose=pack）', async () => {
    getPackOrderMock.mockResolvedValue({
      ...PACK_ORDER,
      status: 'paid',
      paidTx: PACK_PAID.paidTx,
      paidAt: PACK_PAID.paidAt,
      createdAt: '2026-11-12T00:00:00.000Z',
    })
    const res = await request(app).get(`/api/v1/payments/pack-orders/${PACK_ORDER.intentId}`)

    expect(res.status).toBe(200)
    expect(res.body.claimUrl).toBe('https://actora.codes/claim?code=claim_x')
    expect(createClaimMock).toHaveBeenCalledWith({
      tenantId: 'tenant-1',
      email: 'buyer@example.com',
      purpose: 'pack',
      sessionId: PACK_ORDER.intentId,
    })
  })
})

describe('POST /api/v1/payments/pack-orders/:id/confirm', () => {
  it('首次核销 → 发一次性领取码（purpose=pack）', async () => {
    const res = await request(app)
      .post(`/api/v1/payments/pack-orders/${PACK_ORDER.intentId}/confirm`)
      .send({ txHash: PACK_PAID.paidTx })

    expect(res.status).toBe(200)
    expect(res.body.newlyPaid).toBe(true)
    expect(res.body.claimUrl).toBe('https://actora.codes/claim?code=claim_x')
    expect(createClaimMock).toHaveBeenCalledWith({
      tenantId: 'tenant-1',
      email: 'buyer@example.com',
      purpose: 'pack',
      sessionId: PACK_ORDER.intentId,
    })
  })

  it('重复核销（幂等）→ 不再发新码', async () => {
    confirmPackOrderMock.mockResolvedValue({ ...PACK_PAID, newlyPaid: false })
    const res = await request(app)
      .post(`/api/v1/payments/pack-orders/${PACK_ORDER.intentId}/confirm`)
      .send({ txHash: PACK_PAID.paidTx })

    expect(res.status).toBe(200)
    expect(res.body.claimUrl).toBeNull()
    expect(createClaimMock).not.toHaveBeenCalled()
  })

  it('缺 txHash → 400', async () => {
    const res = await request(app)
      .post(`/api/v1/payments/pack-orders/${PACK_ORDER.intentId}/confirm`)
      .send({})
    expect(res.status).toBe(400)
    expect(confirmPackOrderMock).not.toHaveBeenCalled()
  })

  it('链上校验失败 → 422', async () => {
    confirmPackOrderMock.mockRejectedValue(new PlatformOrderError(422, 'transaction is not a valid payment'))
    const res = await request(app)
      .post(`/api/v1/payments/pack-orders/${PACK_ORDER.intentId}/confirm`)
      .send({ txHash: PACK_PAID.paidTx })
    expect(res.status).toBe(422)
    expect(createClaimMock).not.toHaveBeenCalled()
  })
})

describe('POST /api/v1/payments/intents（登录态）', () => {
  it('purpose=pack → 创建买包订单', async () => {
    const res = await request(app)
      .post('/api/v1/payments/intents')
      .send({ purpose: 'pack', sku: PACK_ORDER.sku, chain: 'bsc' })

    expect(res.status).toBe(201)
    expect(createPackOrderMock).toHaveBeenCalledWith(
      expect.objectContaining({ tenantId: 'tenant-1', sku: PACK_ORDER.sku, chain: 'bsc' }),
    )
  })

  it('purpose=plan → 创建套餐订单', async () => {
    const res = await request(app)
      .post('/api/v1/payments/intents')
      .send({ purpose: 'plan', planId: PLAN_ID, chain: 'base' })

    expect(res.status).toBe(201)
    expect(createPlanOrderMock).toHaveBeenCalledWith(
      expect.objectContaining({ tenantId: 'tenant-1', planId: PLAN_ID, chain: 'base' }),
    )
  })

  it('未知 purpose → 400', async () => {
    const res = await request(app)
      .post('/api/v1/payments/intents')
      .send({ purpose: 'nope', chain: 'base' })
    expect(res.status).toBe(400)
  })

  it('GET /intents/:id → 通用视图（plan 前缀路由到 plan 服务）', async () => {
    getPlatformOrderViewMock.mockResolvedValue({ intentId: ORDER.intentId, purpose: 'plan', status: 'created' })
    const res = await request(app).get(`/api/v1/payments/intents/${ORDER.intentId}`)
    expect(res.status).toBe(200)
    expect(getPlatformOrderViewMock).toHaveBeenCalledWith(ORDER.intentId, 'tenant-1')
  })
})
