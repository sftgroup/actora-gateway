// ---------------------------------------------------------------------------
// Actora Gateway — G2 统一判权内部端点契约测试（P6-2 G-1）
// ---------------------------------------------------------------------------
// 覆盖：
//   · allowPay:true 必须带 refId，否则 400 INVALID_REQUEST（且不触达端口）；
//   · allowPay:true 带 refId → 200 + data 原样透传（C5），端口收到 refId；
//   · allowPay:false 纯读无需 refId → 200；
//   · 端口抛错 → 503 DEPENDENCY_UNAVAILABLE（fail-closed，不映射成 4xx）。
// ---------------------------------------------------------------------------
import { describe, it, expect, beforeEach, vi } from 'vitest'
import express from 'express'
import request from 'supertest'

const state = vi.hoisted(() => ({ authorize: vi.fn() }))

vi.mock('../src/config', () => ({
  config: { internalApiToken: 'test-internal-token', orchestrateToken: '', conversationServiceToken: '' },
}))

vi.mock('../src/shared/contracts', () => ({
  agentAuthorizationPort: () => ({ authorize: state.authorize }),
}))

import router from '../src/routes/internal-agent-authorization'

const app = express()
app.use(express.json())
app.use('/internal/v1', router)

function post(body: unknown) {
  return request(app)
    .post('/internal/v1/agent-authorization')
    .set('X-Internal-Token', 'test-internal-token')
    .send(body as object)
}

beforeEach(() => {
  state.authorize.mockReset()
})

describe('POST /internal/v1/agent-authorization（G-1）', () => {
  it('allowPay:true 缺 refId → 400 INVALID_REQUEST，不调用端口', async () => {
    const res = await post({ subject: '0xabc', agentId: 7, opts: { allowPay: true } })
    expect(res.status).toBe(400)
    expect(res.body.error.code).toBe('INVALID_REQUEST')
    expect(state.authorize).not.toHaveBeenCalled()
  })

  it('allowPay:true 带 refId → 200，data 原样透传且端口收到 refId', async () => {
    state.authorize.mockResolvedValue({ allowed: false, chain: 'bsc', status: 402, code: 'NO_SESSION_AUTH' })
    const res = await post({
      subject: '0xabc',
      agentId: 7,
      opts: { allowPay: true, chain: 'bsc', refId: 'run-1' },
    })
    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({
      ok: true,
      error: null,
      data: { allowed: false, chain: 'bsc', status: 402, code: 'NO_SESSION_AUTH' },
    })
    expect(state.authorize).toHaveBeenCalledWith(
      '0xabc',
      7,
      expect.objectContaining({ allowPay: true, chain: 'bsc', refId: 'run-1' }),
    )
  })

  it('allowPay:false 纯读无需 refId → 200', async () => {
    state.authorize.mockResolvedValue({ allowed: true, chain: 'bsc' })
    const res = await post({ subject: '0xabc', agentId: 7 })
    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({ ok: true, data: { allowed: true, chain: 'bsc' } })
    expect(state.authorize).toHaveBeenCalledTimes(1)
  })

  it('端口抛错 → 503 DEPENDENCY_UNAVAILABLE', async () => {
    state.authorize.mockRejectedValue(new Error('pay gate down'))
    const res = await post({
      subject: '0xabc',
      agentId: 7,
      opts: { allowPay: true, refId: 'run-2' },
    })
    expect(res.status).toBe(503)
    expect(res.body.error.code).toBe('DEPENDENCY_UNAVAILABLE')
    expect(res.body.error.retryable).toBe(true)
  })

  it('缺 subject → 400', async () => {
    const res = await post({ agentId: 7 })
    expect(res.status).toBe(400)
    expect(res.body.error.code).toBe('INVALID_REQUEST')
  })
})
