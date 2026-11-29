// Actora Gateway — Agent 单次调用的 HTTP 402 入口单测
// 覆盖：入参校验、402 挑战（PAYMENT-REQUIRED 头）、PAYMENT-SIGNATURE / X-PAYMENT
// 重试（取 txHash 交给结算）、成功回执（PAYMENT-RESPONSE 头）与错误码映射。
import { describe, it, expect, beforeEach, vi } from 'vitest'
import express from 'express'
import request from 'supertest'
import { encodeHeader, decodeHeader } from '@keelcodes/payments'

const execMock = vi.hoisted(() => vi.fn())

vi.mock('../src/domains/dev-ecosystem/services/mcp-executor', () => ({ executeToolCall: execMock }))

import agentCallRouter from '../src/routes/agent-call'

const app = express()
app.use(express.json())
app.use('/api/v1/agents', agentCallRouter)

const TX = `0x${'ab'.repeat(32)}`

const CHALLENGE = {
  x402Version: 2,
  resource: { url: 'https://actora.codes/api/v1/agents/12/call' },
  accepts: [
    {
      scheme: 'exact',
      network: 'eip155:8453',
      amount: '50000',
      asset: '0x00000000000000000000000000000000000000aa',
      payTo: '0x00000000000000000000000000000000000000bb',
      maxTimeoutSeconds: 300,
    },
  ],
}

const PAYMENT_REQUIRED_RESULT = {
  error: 'payment_required',
  identityLevel: 'L0',
  agentId: 12,
  chain: 'Base',
  x402: CHALLENGE,
  paymentRequired: {
    agentId: 12,
    network: 'eip155:8453',
    payTo: '0x00000000000000000000000000000000000000bb',
    amountWei: '50000',
  },
}

function paymentSignature(txHash: string): string {
  return encodeHeader({ x402Version: 2, payload: { txHash } })
}

beforeEach(() => {
  execMock.mockReset()
})

describe('POST /api/v1/agents/:id/call', () => {
  it('agentId 非法或缺少 message → 400，不进入工具执行', async () => {
    const badId = await request(app).post('/api/v1/agents/abc/call').send({ message: 'hi' })
    expect(badId.status).toBe(400)

    const noMessage = await request(app).post('/api/v1/agents/12/call').send({})
    expect(noMessage.status).toBe(400)
    expect(execMock).not.toHaveBeenCalled()
  })

  it('付费 Agent 无凭证 → 402 + PAYMENT-REQUIRED 头（内容与 body.x402 一致）', async () => {
    execMock.mockResolvedValue(PAYMENT_REQUIRED_RESULT)

    const res = await request(app).post('/api/v1/agents/12/call').send({ message: 'hi' })

    expect(res.status).toBe(402)
    expect(res.headers['cache-control']).toBe('no-store')
    expect(decodeHeader(res.headers['payment-required'])).toEqual(CHALLENGE)
    expect(res.body.x402).toEqual(CHALLENGE)
    expect(execMock).toHaveBeenCalledWith(
      'actora_agent_call',
      { agentId: 12, input: 'hi' },
      expect.objectContaining({
        paymentTx: undefined,
        resourceUrl: 'https://actora.codes/api/v1/agents/12/call',
      }),
    )
  })

  it('PAYMENT-SIGNATURE（v2）→ 取其中的 funding tx 交给结算，成功回 PAYMENT-RESPONSE', async () => {
    execMock.mockResolvedValue({
      agentId: 12,
      chain: 'Base',
      network: 'eip155:8453',
      payment: 'x402',
      identityLevel: 'L0',
      amountWei: '50000',
      payer: '0x00000000000000000000000000000000000000cc',
      txHash: TX,
      refId: `x402:${TX}`,
      reply: 'done',
    })

    const res = await request(app)
      .post('/api/v1/agents/12/call')
      .set('PAYMENT-SIGNATURE', paymentSignature(TX))
      .send({ message: 'hi' })

    expect(res.status).toBe(200)
    expect(execMock).toHaveBeenCalledWith(
      'actora_agent_call',
      { agentId: 12, input: 'hi' },
      expect.objectContaining({ paymentTx: TX }),
    )
    expect(res.body.reply).toBe('done')
    expect(decodeHeader(res.headers['payment-response'])).toEqual({
      success: true,
      payer: '0x00000000000000000000000000000000000000cc',
      transaction: TX,
      network: 'eip155:8453',
      amount: '50000',
    })
  })

  it('X-PAYMENT（v1 txHash）同样生效', async () => {
    execMock.mockResolvedValue({ agentId: 12, payment: 'x402', amountWei: '50000', txHash: TX, reply: 'ok' })

    const res = await request(app)
      .post('/api/v1/agents/12/call')
      .set('X-PAYMENT', TX)
      .send({ input: 'hi' })

    expect(res.status).toBe(200)
    expect(execMock).toHaveBeenCalledWith(
      'actora_agent_call',
      { agentId: 12, input: 'hi' },
      expect.objectContaining({ paymentTx: TX }),
    )
  })

  it('非法 PAYMENT-SIGNATURE 按未付款处理 → 402', async () => {
    execMock.mockResolvedValue(PAYMENT_REQUIRED_RESULT)

    const res = await request(app)
      .post('/api/v1/agents/12/call')
      .set('PAYMENT-SIGNATURE', 'not-a-valid-header')
      .send({ message: 'hi' })

    expect(res.status).toBe(402)
    expect(execMock).toHaveBeenCalledWith(
      'actora_agent_call',
      expect.anything(),
      expect.objectContaining({ paymentTx: undefined }),
    )
  })

  it('Keel gate 挑战 → 透传 PAYMENT-REQUIRED 头与 v1 body', async () => {
    const keelChallenge = {
      action: 'challenge',
      status: 402,
      headers: { 'PAYMENT-REQUIRED': encodeHeader(CHALLENGE) },
      body: {
        x402Version: 1,
        error: 'payment signature is required',
        accepts: [{ scheme: 'exact', maxAmountRequired: '10000', network: 'base' }],
      },
    }
    execMock.mockResolvedValue({
      error: 'payment_required',
      agentId: 12,
      chain: 'Base',
      keelGate: keelChallenge,
      paymentRequired: { agentId: 12, payTo: '0x00000000000000000000000000000000000000bb' },
      instructions: 'retry with x402',
    })

    const res = await request(app).post('/api/v1/agents/12/call').send({ message: 'hi' })

    expect(res.status).toBe(402)
    expect(res.headers['cache-control']).toBe('no-store')
    expect(decodeHeader(res.headers['payment-required'])).toEqual(CHALLENGE)
    expect(res.body).toMatchObject({
      error: 'payment_required',
      gateError: 'payment signature is required',
      x402Version: 1,
      agentId: 12,
      chain: 'Base',
    })
  })

  it('Keel gate 已结算 → 透传 PAYMENT-RESPONSE 并解析回执', async () => {
    const receipt = {
      success: true,
      transaction: TX,
      network: 'eip155:8453',
      payer: '0x00000000000000000000000000000000000000cc',
      amount: '10000',
    }
    execMock.mockResolvedValue({
      agentId: 12,
      chain: 'Base',
      network: 'eip155:8453',
      payment: 'x402',
      identityLevel: 'L0',
      amountWei: '10000',
      keelReceiptHeaders: { 'PAYMENT-RESPONSE': encodeHeader(receipt) },
      reply: 'done',
    })

    const res = await request(app).post('/api/v1/agents/12/call').send({ message: 'hi' })

    expect(res.status).toBe(200)
    expect(decodeHeader(res.headers['payment-response'])).toEqual(receipt)
    expect(res.body.paymentReceipt).toEqual(receipt)
    expect(res.body.reply).toBe('done')
  })


  it('免费 Agent → 200，不写支付回执头', async () => {
    execMock.mockResolvedValue({ agentId: 12, chain: 'Base', payment: 'free', reply: 'hello' })

    const res = await request(app).post('/api/v1/agents/12/call').send({ message: 'hi' })

    expect(res.status).toBe(200)
    expect(res.body.payment).toBe('free')
    expect(res.headers['payment-response']).toBeUndefined()
  })

  it('错误码映射：BYOK 缺失 409 / 限速 429 / 交易已用 409 / 交易无效 422', async () => {
    execMock.mockResolvedValueOnce({ error: 'developer_llm_key_required' })
    const noKey = await request(app).post('/api/v1/agents/12/call').send({ message: 'hi' })
    expect(noKey.status).toBe(409)

    execMock.mockResolvedValueOnce({ error: 'rate_limited', retryAfter: 30 })
    const limited = await request(app).post('/api/v1/agents/12/call').send({ message: 'hi' })
    expect(limited.status).toBe(429)
    expect(limited.headers['retry-after']).toBe('30')

    execMock.mockResolvedValueOnce({ error: 'payment_tx_used' })
    const used = await request(app).post('/api/v1/agents/12/call').send({ message: 'hi' })
    expect(used.status).toBe(409)

    execMock.mockResolvedValueOnce({ error: 'payment_invalid' })
    const invalid = await request(app).post('/api/v1/agents/12/call').send({ message: 'hi' })
    expect(invalid.status).toBe(422)

    execMock.mockResolvedValueOnce({ error: 'x402_settlement_quota_exhausted' })
    const exhausted = await request(app).post('/api/v1/agents/12/call').send({ message: 'hi' })
    expect(exhausted.status).toBe(503)
    expect(exhausted.body.error).toBe('x402_settlement_quota_exhausted')
    expect(exhausted.headers['payment-required']).toBeUndefined()
  })
})
