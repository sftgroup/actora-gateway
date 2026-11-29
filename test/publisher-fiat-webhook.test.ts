// Actora Gateway — 发布者支付回调单测
// 覆盖：未配置密钥 404 / 伪造签名 400 / Stripe 事件开通 / 事件幂等 /
//       取消订阅 / 计划不匹配 404 / 不支持的事件忽略。
// DB 与链上读全 mock，唯一真实执行的是 HMAC 验签。
import { createHmac } from 'node:crypto'
import { describe, it, expect, beforeEach, vi } from 'vitest'
import express from 'express'
import request from 'supertest'

const queryMock = vi.hoisted(() => vi.fn())
const getPlanMock = vi.hoisted(() => vi.fn())
const ensureTenantMock = vi.hoisted(() => vi.fn())
const findTenantMock = vi.hoisted(() => vi.fn())
const createClaimMock = vi.hoisted(() => vi.fn())

vi.mock('../src/lib/db', () => ({ getPool: () => ({ query: queryMock }) }))
vi.mock('../src/services/chain-data-reader', () => ({
  log: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
  chainDataReader: { getPlan: getPlanMock },
}))
vi.mock('../src/services/walletless-identity', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/services/walletless-identity')>()
  return {
    ...actual,
    ensureWalletlessTenant: ensureTenantMock,
    findTenantIdByAddress: findTenantMock,
  }
})

import { bindClaimCodesPort } from '../src/shared/contracts'
import fiatRouter from '../src/routes/fiat'

const app = express()
app.use(express.json({ verify: (req: any, _res, buf) => { req.rawBody = buf } }))
app.use('/api/v1/fiat', fiatRouter)

const SECRET = 'whsec_publisher_secret_123'
const OTHER_SECRET = 'whsec_attacker_secret_456'
const SUBSCRIBER = '0x00000000000000000000000000000000000000Aa'
const AGENT_ID = -5
const PLAN_ID = 3

function sign(body: string, secret = SECRET, ts = Math.floor(Date.now() / 1000)): string {
  const v1 = createHmac('sha256', secret).update(`${ts}.${body}`).digest('hex')
  return `t=${ts},v1=${v1}`
}

function stripeEvent(type: string, object: Record<string, unknown>, id = 'evt_1'): string {
  return JSON.stringify({ id, type, data: { object } })
}

function paidEvent(planId = PLAN_ID, id = 'evt_1'): string {
  return stripeEvent(
    'checkout.session.completed',
    {
      id: 'cs_1',
      subscription: 'sub_1',
      metadata: { subscriber: SUBSCRIBER, plan_id: String(planId) },
    },
    id,
  )
}

function queue(...results: Array<{ rows: any[]; rowCount?: number }>): void {
  for (const r of results) queryMock.mockResolvedValueOnce(r)
}

function post(path: string, body: string, signature: string, header = 'Stripe-Signature') {
  return request(app)
    .post(path)
    .set('Content-Type', 'application/json')
    .set(header, signature)
    .send(body)
}

beforeEach(() => {
  queryMock.mockReset()
  getPlanMock.mockReset()
  ensureTenantMock.mockReset()
  findTenantMock.mockReset()
  createClaimMock.mockReset()
  ensureTenantMock.mockImplementation(async (email: string) => ({
    tenantId: 'tenant-walletless',
    address: `stripe:${email}`,
  }))
  findTenantMock.mockResolvedValue('tenant-walletless')
  createClaimMock.mockResolvedValue({
    code: `claim_${'ab'.repeat(24)}`,
    claimUrl: 'https://actora.codes/claim?code=claim_abab',
  })
  bindClaimCodesPort({
    createClaim: createClaimMock,
    consumeBySession: vi.fn(),
    consumeByCode: vi.fn(),
  })
})

describe('POST /api/v1/fiat/publisher-webhook/:chain/:agentId', () => {
  it('该上架未配置回调密钥 → 404', async () => {
    queue({ rows: [] })
    const body = paidEvent()
    const res = await post(`/api/v1/fiat/publisher-webhook/central/${AGENT_ID}`, body, sign(body))

    expect(res.status).toBe(404)
    expect(res.body.error).toMatch(/not configured/)
  })

  it('签名密钥不匹配 → 400，不落库', async () => {
    queue({ rows: [{ payment_webhook_secret: SECRET }] })
    const body = paidEvent()
    const res = await post(
      `/api/v1/fiat/publisher-webhook/central/${AGENT_ID}`,
      body,
      sign(body, OTHER_SECRET),
    )

    expect(res.status).toBe(400)
    expect(res.body.error).toMatch(/invalid signature/)
    expect(queryMock).toHaveBeenCalledTimes(1)
  })

  it('合法 Stripe 事件 → 以 provider=publisher 开通订阅', async () => {
    queue(
      { rows: [{ payment_webhook_secret: SECRET }] }, // 1) 读密钥
      { rows: [{}] }, // 2) central_plans 校验
      { rows: [{ price_usd_cents: 1900 }] }, // 3) 计划美元价
      { rows: [{ id: 9, expires_at: '2026-12-02T00:00:00.000Z' }] }, // 4) INSERT
    )
    const body = paidEvent()

    const res = await post(
      `/api/v1/fiat/publisher-webhook/central/${AGENT_ID}`,
      body,
      sign(body),
      'X-Actora-Signature',
    )

    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({ received: true, subscriptionId: 9 })
    const insert = queryMock.mock.calls.find(([sql]) =>
      String(sql).includes('INSERT INTO fiat_subscriptions'),
    )
    expect(String(insert![0])).toContain("'publisher'")
    expect(insert![1]).toEqual([
      SUBSCRIBER.toLowerCase(), AGENT_ID, PLAN_ID, 'sub_1', 1900, 'month', 2_592_000, 'evt_1',
    ])
  })

  it('invoice.paid 且 subscription 被 expand 成对象 → 取对象 id', async () => {
    queue(
      { rows: [{ payment_webhook_secret: SECRET }] },
      { rows: [{}] },
      { rows: [{ price_usd_cents: 1900 }] },
      { rows: [{ id: 10, expires_at: '2026-12-02T00:00:00.000Z' }] },
    )
    // Stripe 2025-03-31 起 invoice 的订阅引用在 subscription_details 下，且可能被展开。
    const body = stripeEvent(
      'invoice.paid',
      {
        id: 'in_1',
        subscription_details: { subscription: { id: 'sub_expanded', object: 'subscription' } },
        metadata: { subscriber: SUBSCRIBER, plan_id: String(PLAN_ID) },
      },
      'evt_inv_1',
    )

    const res = await post(`/api/v1/fiat/publisher-webhook/central/${AGENT_ID}`, body, sign(body))

    expect(res.status).toBe(200)
    const insert = queryMock.mock.calls.find(([sql]) =>
      String(sql).includes('INSERT INTO fiat_subscriptions'),
    )
    expect(insert![1][3]).toBe('sub_expanded')
  })

  it('同一事件重投 → 不重复续期（duplicate）', async () => {
    queue(
      { rows: [{ payment_webhook_secret: SECRET }] },
      { rows: [{}] },
      { rows: [{ price_usd_cents: 1900 }] },
      { rows: [] }, // INSERT ... WHERE last_event_id IS DISTINCT → 冲突且同事件
      { rows: [{ id: 9, expires_at: '2026-12-02T00:00:00.000Z' }] },
    )
    const body = paidEvent()

    const res = await post(`/api/v1/fiat/publisher-webhook/central/${AGENT_ID}`, body, sign(body))

    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({ received: true, duplicate: true, subscriptionId: 9 })
  })

  it('取消事件 → status=cancelled', async () => {
    queue(
      { rows: [{ payment_webhook_secret: SECRET }] },
      { rows: [], rowCount: 1 },
    )
    const body = stripeEvent('customer.subscription.deleted', { id: 'sub_1' })

    const res = await post(`/api/v1/fiat/publisher-webhook/central/${AGENT_ID}`, body, sign(body))

    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({ received: true, canceled: true })
    const upd = queryMock.mock.calls.find(([sql]) =>
      String(sql).includes("status = 'cancelled'"),
    )
    expect(upd![1]).toEqual(['sub_1', AGENT_ID, 'evt_1'])
  })

  it('计划不属于该 Agent → 404，不落库', async () => {
    queue(
      { rows: [{ payment_webhook_secret: SECRET }] },
      { rows: [] }, // central_plans 无此计划
    )
    const body = paidEvent()

    const res = await post(`/api/v1/fiat/publisher-webhook/central/${AGENT_ID}`, body, sign(body))

    expect(res.status).toBe(404)
    expect(res.body.error).toMatch(/plan not found/)
    expect(
      queryMock.mock.calls.some(([sql]) => String(sql).includes('INSERT INTO fiat_subscriptions')),
    ).toBe(false)
  })

  it('链上计划归属不匹配 → 404', async () => {
    queue({ rows: [{ payment_webhook_secret: SECRET }] })
    getPlanMock.mockResolvedValue({ agentId: 999, active: true })
    const body = paidEvent()

    const res = await post('/api/v1/fiat/publisher-webhook/bsc/7', body, sign(body))

    expect(res.status).toBe(404)
    expect(getPlanMock).toHaveBeenCalledWith('bsc', PLAN_ID)
  })

  it('不支持的 Stripe 事件类型 → 200 忽略（不让对方无限重投）', async () => {
    queue({ rows: [{ payment_webhook_secret: SECRET }] })
    const body = stripeEvent('customer.created', { id: 'cus_1' })

    const res = await post(`/api/v1/fiat/publisher-webhook/central/${AGENT_ID}`, body, sign(body))

    expect(res.status).toBe(200)
    expect(res.body.received).toBe(true)
    expect(res.body.ignored).toMatch(/unsupported event type/)
  })
})

describe('POST /api/v1/fiat/publisher-webhook — 无钱包订阅者（邮箱）', () => {
  function emailPaidEvent(): string {
    return stripeEvent(
      'checkout.session.completed',
      {
        id: 'cs_email_1',
        subscription: 'sub_email_1',
        metadata: {
          subscriber_email: 'Buyer@Example.com',
          plan_id: String(PLAN_ID),
          amount_cents: '1900',
        },
      },
      'evt_email_1',
    )
  }

  it('邮箱订阅首次开通 → 派生身份、落库并返回一次性领取码', async () => {
    queue(
      { rows: [{ payment_webhook_secret: SECRET }] }, // 1) 读密钥
      { rows: [{}] }, // 2) central_plans 校验
      { rows: [] }, // 3) 首次开通判断（无历史）
      { rows: [{ id: 11, expires_at: '2026-12-02T00:00:00.000Z' }] }, // 4) INSERT
      { rows: [] }, // 5) 补写 subscriber_email
    )
    const body = emailPaidEvent()

    const res = await post(`/api/v1/fiat/publisher-webhook/central/${AGENT_ID}`, body, sign(body))

    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({
      received: true,
      subscriptionId: 11,
      claimCode: `claim_${'ab'.repeat(24)}`,
      claimUrl: expect.stringContaining('/claim?code='),
    })
    expect(ensureTenantMock).toHaveBeenCalledWith('buyer@example.com')
    expect(findTenantMock).toHaveBeenCalledWith('stripe:buyer@example.com')
    expect(createClaimMock).toHaveBeenCalledWith({
      tenantId: 'tenant-walletless',
      email: 'buyer@example.com',
      purpose: 'agent-subscription',
      agentId: AGENT_ID,
      chain: 'central',
    })
    const insert = queryMock.mock.calls.find(([sql]) =>
      String(sql).includes('INSERT INTO fiat_subscriptions'),
    )
    expect(insert![1][0]).toBe('stripe:buyer@example.com')
    const emailUpdate = queryMock.mock.calls.find(([sql]) =>
      String(sql).includes('UPDATE fiat_subscriptions SET subscriber_email'),
    )
    expect(emailUpdate![1]).toEqual(['sub_email_1', 'buyer@example.com'])
  })

  it('非 EVM subscriber 且没有邮箱 → 400，不落库', async () => {
    queue({ rows: [{ payment_webhook_secret: SECRET }] })
    const body = stripeEvent(
      'checkout.session.completed',
      { id: 'cs_2', subscription: 'sub_2', metadata: { subscriber: 'not-a-wallet', plan_id: String(PLAN_ID) } },
      'evt_email_2',
    )

    const res = await post(`/api/v1/fiat/publisher-webhook/central/${AGENT_ID}`, body, sign(body))

    expect(res.status).toBe(400)
    expect(res.body.error).toMatch(/subscriber_email/)
    expect(ensureTenantMock).not.toHaveBeenCalled()
    expect(
      queryMock.mock.calls.some(([sql]) => String(sql).includes('INSERT INTO fiat_subscriptions')),
    ).toBe(false)
  })

  it('非首次开通（重复事件）→ 不发新的领取码', async () => {
    queue(
      { rows: [{ payment_webhook_secret: SECRET }] },
      { rows: [{}] },
      { rows: [{}] }, // 已有订阅历史
      { rows: [{ id: 11, expires_at: '2026-12-02T00:00:00.000Z' }] },
      { rows: [] },
    )
    const body = emailPaidEvent()

    const res = await post(`/api/v1/fiat/publisher-webhook/central/${AGENT_ID}`, body, sign(body))

    expect(res.status).toBe(200)
    expect(res.body.claimCode).toBeUndefined()
    expect(createClaimMock).not.toHaveBeenCalled()
  })
})

describe('GET /api/v1/fiat/status — subscriber 归一化', () => {
  it('校验和大小写地址 → 按小写查询并返回 active', async () => {
    queue({ rows: [{ id: 9, subscriber: SUBSCRIBER.toLowerCase() }] })

    const res = await request(app)
      .get('/api/v1/fiat/status')
      .query({ subscriber: SUBSCRIBER, agentId: AGENT_ID })

    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({ subscriber: SUBSCRIBER.toLowerCase(), active: true })
    expect(queryMock.mock.calls[0][1]).toEqual([SUBSCRIBER.toLowerCase(), AGENT_ID])
  })

  it('缺参 → 400', async () => {
    const res = await request(app).get('/api/v1/fiat/status').query({ subscriber: SUBSCRIBER })

    expect(res.status).toBe(400)
    expect(queryMock).not.toHaveBeenCalled()
  })
})
