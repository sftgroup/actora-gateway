// ---------------------------------------------------------------------------
// Actora U3 — G4 适配层（HTTP 化）测试
// ---------------------------------------------------------------------------
// 验收：U3 走 U3_REMOTE_CALLS=1 时
//   · quote → challenge → settle 的路径与线上形状对齐 /internal/v1；
//   · 写端点携带稳定幂等键（settle 用 txHash，Keel 用入站 X-Request-Id）；
//   · 结算业务失败透传错误码，不吞成成功。
// ---------------------------------------------------------------------------
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Request } from 'express'

import { quoteAgentX402, settleAgentX402, authorizeKeelAgentCall } from '../src/entries/u3-http-clients/payments'
import type { AgentX402Quote } from '../src/entries/u3-http-clients/payments'

const QUOTE: AgentX402Quote = {
  agentId: 7,
  chain: 'base',
  chainId: 8453,
  payTo: '0x00000000000000000000000000000000000000aa',
  asset: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913',
  decimals: 6,
  amount: 1000n,
  priceUsdCents: 1,
}

function jsonResponse(body: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  } as unknown as Response
}

const fetchMock = vi.fn()

beforeEach(() => {
  process.env.U3_REMOTE_CALLS = '1'
  process.env.GATEWAY_INTERNAL_URL = 'http://gateway.internal'
  process.env.U3_INTERNAL_TOKEN = 'u3-token'
  fetchMock.mockReset()
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
  delete process.env.U3_REMOTE_CALLS
  vi.unstubAllGlobals()
})

describe('U3 → /internal/v1 G4', () => {
  it('quote：路径与 body 字段与契约一致，amount 还原为 bigint', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ ok: true, quote: { ...QUOTE, amount: '1000' } }),
    )

    const result = await quoteAgentX402(7, 'base')

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe('http://gateway.internal/internal/v1/x402/quote')
    expect(JSON.parse(String(init.body))).toEqual({ agentId: 7, chain: 'base' })
    expect((init.headers as Record<string, string>)['X-Internal-Token']).toBe('u3-token')
    expect(result).toMatchObject({ ok: true, quote: { agentId: 7, amount: 1000n } })
  })

  it('quote：业务失败透传 code（不抛异常）', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ ok: false, code: 'X402_CHAIN_UNSUPPORTED', message: 'base only' }),
    )

    const result = await quoteAgentX402(7, 'bsc')

    expect(result).toEqual({
      ok: false,
      code: 'X402_CHAIN_UNSUPPORTED',
      message: 'base only',
    })
  })

  it('settle：以 txHash 作为跨重试稳定幂等键', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ ok: true, payer: '0xpayer', amount: '1000', refId: 'x402:0xabc' }),
    )

    const result = await settleAgentX402('0xABC', QUOTE)

    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe('http://gateway.internal/internal/v1/x402/settle')
    expect((init.headers as Record<string, string>)['Idempotency-Key']).toBe('x402-settle:0xabc')
    expect(JSON.parse(String(init.body))).toMatchObject({ txHash: '0xABC', quote: { amount: '1000' } })
    expect(result).toMatchObject({ ok: true, payer: '0xpayer', amount: 1000n })
  })

  it('settle：PAYMENT_TX_USED 透传', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ ok: false, code: 'PAYMENT_TX_USED', message: 'used' }),
    )

    const result = await settleAgentX402('0xabc', QUOTE)

    expect(result).toEqual({ ok: false, code: 'PAYMENT_TX_USED', message: 'used' })
  })

  it('keel-authorize：沿用入站 X-Request-Id 作为幂等键，且屏蔽平台凭证头', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ action: 'challenge' }))
    const req = {
      ip: '127.0.0.1',
      path: '/mcp',
      headers: {
        'x-request-id': 'rid-1',
        'payment-signature': 'sig-1',
        authorization: 'Bearer platform-secret',
      },
    } as unknown as Request

    const outcome = await authorizeKeelAgentCall(req, QUOTE, 'https://example.test/mcp')

    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe('http://gateway.internal/internal/v1/x402/keel-authorize')
    expect((init.headers as Record<string, string>)['Idempotency-Key']).toBe('x402-keel:rid-1')
    const body = JSON.parse(String(init.body))
    expect(body.request.headers['payment-signature']).toBe('sig-1')
    expect(body.request.headers.authorization).toBeUndefined()
    expect(outcome).toEqual({ action: 'challenge' })
  })
})
