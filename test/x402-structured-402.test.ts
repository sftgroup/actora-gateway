// Actora Gateway — x402 结构化 402 body（WS2/PC-3 / AX-7）单测。
// 覆盖：引擎已配置时按 (resource, opts, chain) 透传并原样返回结构化字段；
//       引擎未配置时回落最小 body（payTo 取配置，mode 默认 topup），保证前端可解析。
import { describe, it, expect, vi, beforeEach } from 'vitest'

const engineBody = vi.hoisted(() => vi.fn())
const state = vi.hoisted(() => ({
  x402: undefined as any,
  payTo: '0x00000000000000000000000000000000000000aa',
}))

const PAY_TO = state.payTo

vi.mock('../src/config', () => ({
  config: { x402PayTo: state.payTo },
}))

vi.mock('../src/services/payments', () => ({
  paymentsService: {
    get x402() {
      return state.x402
    },
  },
}))

vi.mock('../src/services/payments-bridge', () => ({ actoraPaymentStore: {} }))

vi.mock('../src/services/chain-data-reader', () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}))

import { paymentRequiredBody } from '../src/services/x402'

beforeEach(() => {
  engineBody.mockReset()
  state.x402 = undefined
})

describe('paymentRequiredBody — 引擎透传', () => {
  it('已配置引擎时按 (resource, opts, chain) 转调并返回结构化字段', () => {
    const body = {
      priceWei: '1000000000000000',
      payTo: PAY_TO,
      resource: '/api/v1/agent/runs',
      resumeRef: 'a2a-123',
      mode: 'subscribe' as const,
      network: 'eip155:56',
      asset: '0x0000000000000000000000000000000000000000',
    }
    engineBody.mockReturnValue(body)
    state.x402 = { paymentRequiredBody: engineBody }

    expect(paymentRequiredBody('bsc', '/api/v1/agent/runs', { resumeRef: 'a2a-123', mode: 'subscribe' })).toEqual(body)
    expect(engineBody).toHaveBeenCalledWith('/api/v1/agent/runs', { resumeRef: 'a2a-123', mode: 'subscribe' }, 'bsc')
  })
})

describe('paymentRequiredBody — 引擎未配置回落', () => {
  it('返回最小可解析 body，mode 默认 topup、resumeRef 默认空串', () => {
    const body = paymentRequiredBody('bsc', '/api/v1/x402/paywall')
    expect(body).toEqual({
      priceWei: '0',
      payTo: PAY_TO,
      resource: '/api/v1/x402/paywall',
      resumeRef: '',
      mode: 'topup',
      network: '',
      asset: '0x0000000000000000000000000000000000000000',
    })
  })
})
