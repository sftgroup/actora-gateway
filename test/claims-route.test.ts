// Actora Gateway — 一次性领取接口单测
// 覆盖：session 校验（未支付 / purpose 不符）、code 格式校验、领取成功的一次性
// 明文 API Key、无效/已用码 404、以及 IP 限速。
import { describe, it, expect, beforeEach, vi } from 'vitest'
import express from 'express'
import request from 'supertest'

const retrieveMock = vi.hoisted(() => vi.fn())
const configuredMock = vi.hoisted(() => vi.fn())
const consumeSessionMock = vi.hoisted(() => vi.fn())
const consumeCodeMock = vi.hoisted(() => vi.fn())

vi.mock('../src/services/stripe', () => ({
  retrieveCheckoutSession: retrieveMock,
  stripeConfigured: configuredMock,
}))
vi.mock('../src/services/chain-data-reader', () => ({
  log: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
}))

import { bindClaimCodesPort } from '../src/shared/contracts'
import claimsRouter from '../src/routes/claims'

const app = express()
app.use(express.json())
app.use('/api/v1/claims', claimsRouter)

const SESSION_ID = 'cs_test_walletless_1'
const CODE = `claim_${'ab'.repeat(24)}`

const CLAIM = {
  tenantId: 'tenant-1',
  address: 'stripe:0123456789abcdef0123456789abcdef01234567',
  email: 'buyer@example.com',
  purpose: 'tenant-plan' as const,
  agentId: null,
  chain: null,
  apiKey: 'actora_live_once',
}

function paidSession(metadata: Record<string, string> = { purpose: 'tenant-plan' }) {
  return { payment_status: 'paid', metadata }
}

beforeEach(() => {
  retrieveMock.mockReset()
  configuredMock.mockReset()
  configuredMock.mockReturnValue(true)
  consumeSessionMock.mockReset()
  consumeCodeMock.mockReset()
  bindClaimCodesPort({
    createClaim: vi.fn(),
    consumeBySession: consumeSessionMock,
    consumeByCode: consumeCodeMock,
  })
})

describe('POST /api/v1/claims/stripe', () => {
  it('缺少 sessionId → 400', async () => {
    const res = await request(app).post('/api/v1/claims/stripe').send({})
    expect(res.status).toBe(400)
    expect(retrieveMock).not.toHaveBeenCalled()
  })

  it('Stripe 未配置 → 503', async () => {
    configuredMock.mockReturnValue(false)
    const res = await request(app).post('/api/v1/claims/stripe').send({ sessionId: SESSION_ID })
    expect(res.status).toBe(503)
  })

  it('未支付或 purpose 不符 → 409，不消耗领取码', async () => {
    retrieveMock.mockResolvedValue({ payment_status: 'unpaid', metadata: { purpose: 'tenant-plan' } })
    const unpaid = await request(app).post('/api/v1/claims/stripe').send({ sessionId: SESSION_ID })
    expect(unpaid.status).toBe(409)

    retrieveMock.mockResolvedValue(paidSession({ purpose: 'agent-subscription' }))
    const wrongPurpose = await request(app).post('/api/v1/claims/stripe').send({ sessionId: SESSION_ID })
    expect(wrongPurpose.status).toBe(409)
    expect(consumeSessionMock).not.toHaveBeenCalled()
  })

  it('已支付 → 返回一次性 API Key，且禁止缓存', async () => {
    retrieveMock.mockResolvedValue(paidSession())
    consumeSessionMock.mockResolvedValue(CLAIM)

    const res = await request(app).post('/api/v1/claims/stripe').send({ sessionId: SESSION_ID })

    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({ apiKey: CLAIM.apiKey, email: CLAIM.email, purpose: 'tenant-plan' })
    expect(res.headers['cache-control']).toBe('no-store')
    expect(consumeSessionMock).toHaveBeenCalledWith(SESSION_ID)
  })

  it('领取码已用或过期 → 404', async () => {
    retrieveMock.mockResolvedValue(paidSession())
    consumeSessionMock.mockResolvedValue(null)

    const res = await request(app).post('/api/v1/claims/stripe').send({ sessionId: SESSION_ID })
    expect(res.status).toBe(404)
  })
})

describe('POST /api/v1/claims/code', () => {
  it('格式非法 → 400', async () => {
    const res = await request(app).post('/api/v1/claims/code').send({ code: 'claim_short' })
    expect(res.status).toBe(400)
    expect(consumeCodeMock).not.toHaveBeenCalled()
  })

  it('合法 code → 返回 API Key', async () => {
    consumeCodeMock.mockResolvedValue({ ...CLAIM, purpose: 'agent-subscription', agentId: 12, chain: 'bsc' })

    const res = await request(app).post('/api/v1/claims/code').send({ code: CODE })

    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({ apiKey: CLAIM.apiKey, purpose: 'agent-subscription', agentId: 12 })
    expect(consumeCodeMock).toHaveBeenCalledWith(CODE)
  })
})

describe('POST /api/v1/claims — IP 限速', () => {
  it('每分钟超过 10 次后返回 429', async () => {
    consumeCodeMock.mockResolvedValue(null)
    const statuses: number[] = []
    for (let i = 0; i < 13; i += 1) {
      const res = await request(app).post('/api/v1/claims/code').send({ code: CODE })
      statuses.push(res.status)
    }
    expect(statuses).toContain(429)
  })
})
