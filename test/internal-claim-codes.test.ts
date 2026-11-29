// ---------------------------------------------------------------------------
// Actora Gateway — /internal/v1/claim-codes（G2 内部契约）测试
// ---------------------------------------------------------------------------
// 覆盖验收点：
//   · 缺少 / 错误内部令牌 → 401；
//   · create 成功返回裸 { code, claimUrl }，入参校验（tenantId/email/purpose/agentId）；
//   · consume-session / consume-code 返回 { claim }，无可用码时为 { claim: null }；
//   · 依赖故障统一映射 503 DEPENDENCY_UNAVAILABLE（retryable）；
//   · 三条端点登记为副作用、不可重试（idempotency=none，owner G2）。
// ---------------------------------------------------------------------------

import { beforeEach, describe, expect, it, vi } from 'vitest'
import express from 'express'
import request from 'supertest'

const state = vi.hoisted(() => ({
  createImpl: null as null | ((input: Record<string, any>) => Promise<unknown>),
  sessionImpl: null as null | ((sessionId: string) => Promise<unknown>),
  codeImpl: null as null | ((code: string) => Promise<unknown>),
  lastCreate: null as null | Record<string, any>,
}))

vi.mock('../src/config', () => ({
  config: {
    internalApiToken: 'test-internal-token',
    orchestrateToken: 'orch-token',
    conversationServiceToken: 'conv-token',
  },
}))

vi.mock('../src/services/claim-codes', () => ({
  createClaim: async (input: Record<string, any>) => {
    state.lastCreate = input
    if (!state.createImpl) throw new Error('create not stubbed')
    return state.createImpl(input)
  },
  consumeClaimBySession: async (sessionId: string) => {
    if (!state.sessionImpl) throw new Error('session not stubbed')
    return state.sessionImpl(sessionId)
  },
  consumeClaimByCode: async (code: string) => {
    if (!state.codeImpl) throw new Error('code not stubbed')
    return state.codeImpl(code)
  },
}))

import router from '../src/routes/internal-claim-codes'
import { getInternalEndpoint } from '../src/shared/contracts/internal-endpoints'

const app = express()
app.use(express.json())
app.use('/internal/v1/claim-codes', router)

const TOKEN = 'test-internal-token'

function withToken(req: request.Test): request.Test {
  return req.set('X-Internal-Token', TOKEN)
}

const validCreateBody = {
  tenantId: 'tenant-1',
  email: 'buyer@example.com',
  purpose: 'tenant-plan',
  sessionId: 'cs_test_1',
  chain: 'bsc',
  agentId: 7,
}

const fakeClaim = {
  tenantId: 'tenant-1',
  address: '0x00000000000000000000000000000000000000aa',
  email: 'buyer@example.com',
  purpose: 'tenant-plan',
  agentId: 7,
  chain: 'bsc',
  apiKey: 'ak_test',
}

beforeEach(() => {
  state.createImpl = null
  state.sessionImpl = null
  state.codeImpl = null
  state.lastCreate = null
})

describe('internal claim-codes — 契约登记', () => {
  it('三条端点均为 G2、POST、副作用（idempotency=none）', () => {
    for (const id of ['claimCodesCreate', 'claimCodesConsumeSession', 'claimCodesConsumeCode']) {
      const spec = getInternalEndpoint(id)
      expect(spec.owner).toBe('G2')
      expect(spec.method).toBe('POST')
      expect(spec.idempotency).toBe('none')
    }
  })
})

describe('internal claim-codes — 鉴权', () => {
  it('缺少 X-Internal-Token → 401 INTERNAL_AUTH_MISSING', async () => {
    const res = await request(app).post('/internal/v1/claim-codes').send(validCreateBody)
    expect(res.status).toBe(401)
    expect(res.body.error.code).toBe('INTERNAL_AUTH_MISSING')
    expect(res.body.error.requestId).toBeTruthy()
  })

  it('令牌错误 → 401 INTERNAL_AUTH_INVALID', async () => {
    const res = await request(app)
      .post('/internal/v1/claim-codes')
      .set('X-Internal-Token', 'wrong')
      .send(validCreateBody)
    expect(res.status).toBe(401)
    expect(res.body.error.code).toBe('INTERNAL_AUTH_INVALID')
  })
})

describe('internal claim-codes — create', () => {
  it('成功返回裸 { code, claimUrl }，并按白名单传参', async () => {
    state.createImpl = async () => ({ code: 'CLAIM-123', claimUrl: 'https://actora.test/claim/CLAIM-123' })
    const res = await withToken(request(app).post('/internal/v1/claim-codes').send(validCreateBody))
    expect(res.status).toBe(200)
    expect(res.body).toEqual({ code: 'CLAIM-123', claimUrl: 'https://actora.test/claim/CLAIM-123' })
    expect(state.lastCreate).toMatchObject({
      tenantId: 'tenant-1',
      email: 'buyer@example.com',
      purpose: 'tenant-plan',
      sessionId: 'cs_test_1',
      chain: 'bsc',
      agentId: 7,
    })
  })

  it('缺少 tenantId → 400 INVALID_REQUEST', async () => {
    const res = await withToken(
      request(app).post('/internal/v1/claim-codes').send({ ...validCreateBody, tenantId: '' }),
    )
    expect(res.status).toBe(400)
    expect(res.body.error.code).toBe('INVALID_REQUEST')
  })

  it('非法 purpose → 400', async () => {
    const res = await withToken(
      request(app).post('/internal/v1/claim-codes').send({ ...validCreateBody, purpose: 'nope' }),
    )
    expect(res.status).toBe(400)
    expect(res.body.error.code).toBe('INVALID_REQUEST')
  })

  it('非整数 agentId → 400', async () => {
    const res = await withToken(
      request(app).post('/internal/v1/claim-codes').send({ ...validCreateBody, agentId: 1.5 }),
    )
    expect(res.status).toBe(400)
    expect(res.body.error.code).toBe('INVALID_REQUEST')
  })

  it('依赖故障 → 503 DEPENDENCY_UNAVAILABLE（retryable）', async () => {
    state.createImpl = async () => {
      throw new Error('db down')
    }
    const res = await withToken(request(app).post('/internal/v1/claim-codes').send(validCreateBody))
    expect(res.status).toBe(503)
    expect(res.body.error.code).toBe('DEPENDENCY_UNAVAILABLE')
    expect(res.body.error.retryable).toBe(true)
  })
})

describe('internal claim-codes — consume', () => {
  it('consume-session 命中返回 { claim }', async () => {
    state.sessionImpl = async (sessionId) => (sessionId === 'cs_test_1' ? fakeClaim : null)
    const res = await withToken(
      request(app).post('/internal/v1/claim-codes/consume-session').send({ sessionId: 'cs_test_1' }),
    )
    expect(res.status).toBe(200)
    expect(res.body.claim).toMatchObject({ tenantId: 'tenant-1', apiKey: 'ak_test' })
  })

  it('consume-session 无可用码 → { claim: null }', async () => {
    state.sessionImpl = async () => null
    const res = await withToken(
      request(app).post('/internal/v1/claim-codes/consume-session').send({ sessionId: 'cs_test_1' }),
    )
    expect(res.status).toBe(200)
    expect(res.body).toEqual({ claim: null })
  })

  it('consume-session 缺少 sessionId → 400', async () => {
    const res = await withToken(
      request(app).post('/internal/v1/claim-codes/consume-session').send({}),
    )
    expect(res.status).toBe(400)
    expect(res.body.error.code).toBe('INVALID_REQUEST')
  })

  it('consume-code 命中返回 { claim }', async () => {
    state.codeImpl = async (code) => (code === 'CLAIM-123' ? fakeClaim : null)
    const res = await withToken(
      request(app).post('/internal/v1/claim-codes/consume-code').send({ code: 'CLAIM-123' }),
    )
    expect(res.status).toBe(200)
    expect(res.body.claim).toMatchObject({ tenantId: 'tenant-1', apiKey: 'ak_test' })
  })

  it('consume-code 无可用码 → { claim: null }', async () => {
    state.codeImpl = async () => null
    const res = await withToken(
      request(app).post('/internal/v1/claim-codes/consume-code').send({ code: 'CLAIM-404' }),
    )
    expect(res.status).toBe(200)
    expect(res.body).toEqual({ claim: null })
  })

  it('consume-code 依赖故障 → 503 DEPENDENCY_UNAVAILABLE（retryable）', async () => {
    state.codeImpl = async () => {
      throw new Error('db down')
    }
    const res = await withToken(
      request(app).post('/internal/v1/claim-codes/consume-code').send({ code: 'CLAIM-123' }),
    )
    expect(res.status).toBe(503)
    expect(res.body.error.code).toBe('DEPENDENCY_UNAVAILABLE')
    expect(res.body.error.retryable).toBe(true)
  })
})
