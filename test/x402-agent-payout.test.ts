// x402 订阅 / 发现端点：收款方必须是 agent 的 payout_address（钱直达开发者）。
// 未配置 → 409 PAYOUT_NOT_CONFIGURED，且不得回落到平台 collector。
import { beforeEach, describe, expect, it, vi } from 'vitest'
import express from 'express'
import request from 'supertest'

const payeeMock = vi.hoisted(() => vi.fn())
const subscribeMock = vi.hoisted(() => vi.fn())
const verifyDirectMock = vi.hoisted(() => vi.fn())
const COLLECTOR = vi.hoisted(() => '0x1111111111111111111111111111111111111111')

vi.mock('../src/services/payments-bridge', () => ({ paymentsBridge: { subscribeX402: subscribeMock } }))
vi.mock('../src/services/x402-direct', () => ({ verifyNativePaymentTo: verifyDirectMock }))
vi.mock('../src/services/chain-data-reader', () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  chainDataReader: {},
}))

vi.mock('../src/services/x402', () => ({
  x402Available: () => true,
  priceWei: () => 1000n,
  paymentRequired: vi.fn(),
  // 与真实实现一致：accepts[] 的 payTo 跟随 opts.payTo（agent 维度下必须等于顶层 payTo）
  paymentRequiredChallenge: (_chain: string, resource?: string, opts?: { payTo?: string }) => ({
    x402Version: 2,
    ...(resource ? { resource: { url: resource } } : {}),
    accepts: [
      {
        scheme: 'exact',
        network: 'eip155:56',
        amount: '1000',
        asset: '0x0000000000000000000000000000000000000000',
        payTo: opts?.payTo ?? COLLECTOR,
        maxTimeoutSeconds: 300,
      },
    ],
  }),
  stablecoinEntries: () => [],
  x402Guard: (_req: unknown, _res: unknown, next: () => void) => next(),
  collectorEntries: () => [
    { chain: 'bsc', payTo: COLLECTOR, priceWei: '1000', maxAmountWei: '', source: 'default' },
  ],
}))

import x402Router from '../src/routes/x402'
import { bindAgentPayeePort } from '../src/shared/contracts'

bindAgentPayeePort({ payee: payeeMock })

const PAYEE = '0x2222222222222222222222222222222222222222'
const SUBSCRIBER = '0x3333333333333333333333333333333333333333'
const TX = '0x' + 'ab'.repeat(32)

const app = express()
app.use(express.json())
app.use('/api/v1/x402', x402Router)

beforeEach(() => {
  vi.clearAllMocks()
  payeeMock.mockResolvedValue({ payTo: PAYEE, source: 'configured' })
  subscribeMock.mockResolvedValue({ subscriptionId: 7, expiresAt: '2026-12-01T00:00:00.000Z', creditedWei: '1000' })
  verifyDirectMock.mockResolvedValue(1000n)
})

describe('GET /api/v1/x402/info?agentId=', () => {
  it('返回该 agent 的 payout_address，而不是平台 collector', async () => {
    const res = await request(app).get('/api/v1/x402/info?agentId=5')

    expect(res.status).toBe(200)
    expect(res.body.payTo).toBe(PAYEE)
    expect(res.body.accepts[0].payTo).toBe(PAYEE)
    expect(res.body.payeeSource).toBe('configured')
    expect(payeeMock).toHaveBeenCalledWith(5, expect.any(String))
  })

  it('未配置收款地址 → 409 PAYOUT_NOT_CONFIGURED', async () => {
    payeeMock.mockResolvedValue(null)

    const res = await request(app).get('/api/v1/x402/info?agentId=5')

    expect(res.status).toBe(409)
    expect(res.body.error).toBe('PAYOUT_NOT_CONFIGURED')
  })

  it('不带 agentId 时保持平台发现面（兼容旧调用）', async () => {
    const res = await request(app).get('/api/v1/x402/info')

    expect(res.status).toBe(200)
    expect(res.body.payTo).toBe(COLLECTOR)
    expect(res.body.accepts[0].payTo).toBe(COLLECTOR)
    expect(payeeMock).not.toHaveBeenCalled()
  })
})

describe('POST /api/v1/x402/subscribe', () => {
  const body = { subscriber: SUBSCRIBER, agentId: 5, planId: 1, period: 'month', txHash: TX }

  it('未配置收款地址 → 409，且不发起验链', async () => {
    payeeMock.mockResolvedValue(null)

    const res = await request(app).post('/api/v1/x402/subscribe').send(body)

    expect(res.status).toBe(409)
    expect(res.body.error).toBe('PAYOUT_NOT_CONFIGURED')
    expect(subscribeMock).not.toHaveBeenCalled()
  })

  it('按 agent 收款地址验链并登记订阅（verify 绑定 payTo）', async () => {
    const res = await request(app).post('/api/v1/x402/subscribe').send(body)

    expect(res.status).toBe(200)
    expect(res.body.subscriptionId).toBe(7)
    expect(subscribeMock).toHaveBeenCalledTimes(1)

    // 网关下发的 verify 只校验「打到 payout_address」的交易
    const arg = subscribeMock.mock.calls[0][0] as { verify: (tx: string, chain: string) => Promise<bigint | null> }
    await expect(arg.verify(TX, 'bsc')).resolves.toBe(1000n)
    expect(verifyDirectMock).toHaveBeenCalledWith(TX, 'bsc', PAYEE)
  })

  it('验链失败 / 付款方不符 → 422', async () => {
    subscribeMock.mockResolvedValue(null)

    const res = await request(app).post('/api/v1/x402/subscribe').send(body)

    expect(res.status).toBe(422)
  })
})
