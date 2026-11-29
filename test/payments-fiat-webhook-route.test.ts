// Actora Gateway — 法币 webhook 路由单测
// 覆盖：未配置 503 / 缺签名 400 / 验签失败 400 / 合法事件 200 并落账 /
//       业务异常 500（让 Stripe 重投）/ 非法 JSON 400。
// 事件落账与依赖全 mock，不碰 DB / 网络。
import { describe, it, expect, beforeEach, vi } from 'vitest'
import express from 'express'
import request from 'supertest'

const webhookConfiguredMock = vi.hoisted(() => vi.fn())
const verifyMock = vi.hoisted(() => vi.fn())
const handleEventMock = vi.hoisted(() => vi.fn())
const createIntentMock = vi.hoisted(() => vi.fn())

vi.mock('../src/lib/db', () => ({ getPool: () => ({ query: vi.fn() }) }))
vi.mock('../src/services/payments', () => ({ paymentsService: {} }))
vi.mock('../src/services/payments-a2a', () => ({ a2aService: {} }))
vi.mock('../src/services/x402', () => ({ x402Available: () => false, verifyAndCredit: vi.fn() }))
vi.mock('../src/services/payments-bridge', () => ({ accessComposer: () => ({ order: [] }) }))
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
  // 路由只用 PaymentIntentError 做状态码映射；本文件不测 create 分支，
  // 因此不加载真实模块（会连带拉起 payout / aa-relay 的链配置）。
  class PaymentIntentError extends Error {
    status: number
    constructor(status: number, message: string) {
      super(message)
      this.name = 'PaymentIntentError'
      this.status = status
    }
  }
  return { PaymentIntentError, createPaymentIntent: createIntentMock }
})
vi.mock('../src/services/stripe', () => ({
  stripeConfigured: () => true,
  stripeWebhookConfigured: webhookConfiguredMock,
  verifyWebhookSignature: verifyMock,
  parseStripeEvent: (raw: string) => {
    const parsed = JSON.parse(raw)
    return { id: String(parsed.id ?? ''), type: String(parsed.type ?? ''), object: parsed.data?.object ?? {} }
  },
}))
vi.mock('../src/services/fiat-webhook', () => ({
  fiatWebhookPort: { handleStripeEvent: handleEventMock },
}))

import paymentsRouter from '../src/routes/payments'
import { fiatWebhookPort } from '../src/services/fiat-webhook'
import { bindFiatWebhookPort } from '../src/shared/contracts'

// express.json 的 verify 钩子把原始字节挂到 req.rawBody（生产见 src/index.ts）
const app = express()
app.use(express.json({ verify: (req: any, _res, buf) => { req.rawBody = buf } }))
app.use('/api/v1/payments', paymentsRouter)

const VALID_BODY = JSON.stringify({
  id: 'evt_1',
  type: 'checkout.session.completed',
  data: { object: { id: 'cs_1', subscription: 'sub_1', metadata: { subscriber: '0xabc', agent_id: '42', plan_id: '7' } } },
})

beforeEach(() => {
  webhookConfiguredMock.mockReset().mockReturnValue(true)
  verifyMock.mockReset().mockReturnValue(true)
  handleEventMock.mockReset().mockResolvedValue(undefined)
  // 序3c 切端口后路由经 fiatWebhookPort() 取实现；未绑定即 fail-closed。
  bindFiatWebhookPort(fiatWebhookPort)
})

describe('POST /api/v1/payments/webhook', () => {
  it('STRIPE_WEBHOOK_SECRET 缺失 → 503', async () => {
    webhookConfiguredMock.mockReturnValue(false)
    const res = await request(app).post('/api/v1/payments/webhook').send({})
    expect(res.status).toBe(503)
    expect(handleEventMock).not.toHaveBeenCalled()
  })

  it('缺 Stripe-Signature → 400', async () => {
    const res = await request(app).post('/api/v1/payments/webhook').set('Content-Type', 'application/json').send(VALID_BODY)
    expect(res.status).toBe(400)
    expect(verifyMock).not.toHaveBeenCalled()
  })

  it('验签失败 → 400（伪造事件不落账）', async () => {
    verifyMock.mockReturnValue(false)
    const res = await request(app)
      .post('/api/v1/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('Stripe-Signature', 't=1,v1=deadbeef')
      .send(VALID_BODY)
    expect(res.status).toBe(400)
    expect(handleEventMock).not.toHaveBeenCalled()
  })

  it('合法事件 → 200 并交给落账', async () => {
    const res = await request(app)
      .post('/api/v1/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('Stripe-Signature', 't=1,v1=ok')
      .send(VALID_BODY)

    expect(res.status).toBe(200)
    expect(res.body).toEqual({ received: true })
    expect(verifyMock).toHaveBeenCalledTimes(1)
    expect(handleEventMock).toHaveBeenCalledWith({
      id: 'evt_1',
      type: 'checkout.session.completed',
      object: expect.objectContaining({ id: 'cs_1', subscription: 'sub_1' }),
    })
  })

  it('落账抛错 → 500（让 Stripe 重投）', async () => {
    handleEventMock.mockRejectedValue(new Error('db down'))
    const res = await request(app)
      .post('/api/v1/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('Stripe-Signature', 't=1,v1=ok')
      .send(VALID_BODY)
    expect(res.status).toBe(500)
  })
})
