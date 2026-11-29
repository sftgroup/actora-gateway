// Actora Gateway — MCP 入口的 x402 付款语义
// 付费工具 actora_agent_call 未付款时必须返回 HTTP 402 + PAYMENT-REQUIRED，
// 额度用尽返回 503，结算成功把 PAYMENT-RESPONSE 透传到 HTTP 头。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import express from 'express'
import request from 'supertest'

const executeMock = vi.hoisted(() => vi.fn())
vi.mock('../src/domains/dev-ecosystem/services/mcp-executor', () => ({ executeToolCall: executeMock }))

import { config } from '../src/config'
import mcpRouter from '../src/routes/mcp'

const app = express()
app.use(express.json())
app.use('/mcp', mcpRouter)

const call = (arguments_: Record<string, unknown> = {}) =>
  request(app)
    .post('/mcp')
    .send({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'actora_agent_call', arguments: { agentId: 12, input: 'hi', ...arguments_ } },
    })

const CHALLENGE = {
  action: 'challenge' as const,
  status: 402,
  headers: { 'PAYMENT-REQUIRED': 'v2-challenge', 'X-PAYMENT-REQUIRED': 'v1-challenge' },
  body: { x402Version: 1, accepts: [{ network: 'base', maxAmountRequired: '10000' }] },
}

const original = {
  enabled: config.keelX402Enabled,
  solanaPayTo: config.keelX402SolanaPayTo,
}

beforeEach(() => {
  executeMock.mockReset()
  config.keelX402Enabled = true
})

afterEach(() => {
  config.keelX402Enabled = original.enabled
  config.keelX402SolanaPayTo = original.solanaPayTo
})

describe('POST /mcp — actora_agent_call 付款语义', () => {
  it('未付款 → HTTP 402 + PAYMENT-REQUIRED 头，body 保留 v1 挑战', async () => {
    executeMock.mockResolvedValue({
      error: 'payment_required',
      identityLevel: 'L0',
      agentId: 12,
      chain: 'Base',
      keelGate: CHALLENGE,
      paymentRequired: { agentId: 12, amountWei: '10000', network: 'eip155:8453' },
      instructions: 'retry with PAYMENT-SIGNATURE',
    })

    const res = await call()

    expect(res.status).toBe(402)
    expect(res.headers['payment-required']).toBe('v2-challenge')
    expect(res.headers['cache-control']).toBe('no-store')
    expect(res.body.error).toMatchObject({
      code: -32402,
      message: 'payment_required',
      data: {
        x402Version: 1,
        agentId: 12,
        paymentRequired: { amountWei: '10000' },
      },
    })

    // 注入 Keel gate 与资源地址，供 executor 走托管轨
    const ctx = executeMock.mock.calls[0][2]
    expect(typeof ctx.paymentGate).toBe('function')
    expect(ctx.resourceUrl).toBe(`${config.oauthIssuer}/mcp`)
  })

  it('月度额度用尽 → HTTP 503', async () => {
    executeMock.mockResolvedValue({
      error: 'x402_settlement_quota_exhausted',
      agentId: 12,
      message: 'quota exhausted',
    })

    const res = await call()

    expect(res.status).toBe(503)
    expect(res.body.error.message).toBe('x402_settlement_quota_exhausted')
  })

  it('开发者收款地址未登记 → HTTP 409 x402_payee_not_ready', async () => {
    executeMock.mockResolvedValue({
      error: 'x402_payee_not_ready',
      agentId: 12,
      payTo: '0x00000000000000000000000000000000000000dd',
      listingStatus: 'pending',
      message: 'payee listing not approved',
    })

    const res = await call()

    expect(res.status).toBe(409)
    expect(res.body.error).toMatchObject({
      code: -32409,
      message: 'x402_payee_not_ready',
      data: { payTo: '0x00000000000000000000000000000000000000dd' },
    })
  })

  it('结算成功 → PAYMENT-RESPONSE 透传到头，正文不重复回执头', async () => {
    executeMock.mockResolvedValue({
      agentId: 12,
      chain: 'Base',
      payment: 'x402',
      reply: 'paid reply',
      keelReceiptHeaders: { 'PAYMENT-RESPONSE': 'receipt', 'X-PAYMENT-RESPONSE': 'receipt' },
    })

    const res = await call()

    expect(res.status).toBe(200)
    expect(res.headers['payment-response']).toBe('receipt')
    expect(res.headers['x-payment-response']).toBe('receipt')
    const text = res.body.result.content[0].text as string
    expect(text).toContain('paid reply')
    expect(text).not.toContain('keelReceiptHeaders')
  })
})
