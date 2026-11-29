// ---------------------------------------------------------------------------
// Actora Gateway — /internal/v1/llm（G3）契约测试
// ---------------------------------------------------------------------------
// 覆盖 U3 的 3 个只读端点：
//   POST /internal/v1/llm/resolve      → agent-llm.resolveAgentLlm
//   POST /internal/v1/llm/daily-cap    → agent-llm.checkAgentPlatformDailyCap
//   POST /internal/v1/llm/owner-key    → agent-owner-llm.hasDefaultLlmKey /
//                                        resolveAgentOwnerLlmKey
// 断言：路径与 U3_ENDPOINTS 一致；入参校验 400；依赖故障 500；鉴权 401。
// ---------------------------------------------------------------------------
import { beforeEach, describe, expect, it, vi } from 'vitest'
import express from 'express'
import request from 'supertest'

const state = vi.hoisted(() => ({
  throwFor: null as string | null,
}))

vi.mock('../src/config', () => ({
  config: {
    internalApiToken: 'test-internal-api-token',
    orchestrateToken: 'test-orchestrate-token',
  },
}))

vi.mock('../src/services/agent-llm', () => ({
  resolveAgentLlm: async (agentId: number, chain: string) => {
    if (state.throwFor === 'resolve') throw new Error('db down')
    if (agentId === 0) return { mode: 'none', reason: 'no_tenant' }
    return {
      mode: 'platform',
      ownerTenantId: 'tenant-1',
      ownerWallet: '0xowner',
      model: chain === 'bsc' ? 'gpt-4o-mini' : null,
      dailyLimit: 500,
    }
  },
  checkAgentPlatformDailyCap: async (agentId: number, limit: number) => {
    if (state.throwFor === 'daily-cap') throw new Error('db down')
    if (!Number.isFinite(limit) || limit <= 0) return null
    return { used: agentId, limit }
  },
}))

vi.mock('../src/services/agent-owner-llm', () => ({
  hasDefaultLlmKey: async (owner: string | null | undefined) => {
    if (state.throwFor === 'owner-key') throw new Error('db down')
    return owner === '0xowner'
  },
  resolveAgentOwnerLlmKey: async (agentId: number) => {
    if (state.throwFor === 'owner-key') throw new Error('db down')
    if (agentId === 0) return null
    return { apiKey: 'sk-test', endpoint: 'https://api.example.com', model: 'm' }
  },
}))

import router from '../src/routes/internal-llm'

const app = express()
app.use(express.json())
app.use('/internal/v1/llm', router)

const TOKEN = 'test-orchestrate-token'
const REQUEST_ID = '33333333-3333-4333-8333-333333333333'

function post(path: string, body: Record<string, unknown>, token = TOKEN) {
  return request(app)
    .post(path)
    .set('X-Internal-Token', token)
    .set('X-Request-Id', REQUEST_ID)
    .send(body)
}

beforeEach(() => {
  state.throwFor = null
})

describe('G3 /internal/v1/llm 路由', () => {
  it('三个端点均挂载在 /internal/v1/llm 子路径', async () => {
    for (const path of ['/resolve', '/daily-cap', '/owner-key']) {
      const res = await post(`/internal/v1/llm${path}`, {})
      // 路径不存在时是 404；存在但参数非法时是 400 INVALID_REQUEST。
      expect(res.status).toBe(400)
      expect(res.body.error.code).toBe('INVALID_REQUEST')
    }
  })
})

describe('POST /internal/v1/llm/resolve', () => {
  it('返回解析结果并回写 X-Request-Id', async () => {
    const res = await post('/internal/v1/llm/resolve', { agentId: 7, chain: 'bsc' })
    expect(res.status).toBe(200)
    expect(res.headers['x-request-id']).toBe(REQUEST_ID)
    expect(res.body).toMatchObject({ mode: 'platform', dailyLimit: 500 })
  })

  it('缺 agentId → 400 INVALID_REQUEST', async () => {
    const res = await post('/internal/v1/llm/resolve', { chain: 'bsc' })
    expect(res.status).toBe(400)
    expect(res.body.error.code).toBe('INVALID_REQUEST')
  })

  it('空 chain → 400 INVALID_REQUEST', async () => {
    const res = await post('/internal/v1/llm/resolve', { agentId: 7, chain: '  ' })
    expect(res.status).toBe(400)
    expect(res.body.error.code).toBe('INVALID_REQUEST')
  })

  it('服务异常 → 500 INTERNAL_ERROR（retryable）', async () => {
    state.throwFor = 'resolve'
    const res = await post('/internal/v1/llm/resolve', { agentId: 7, chain: 'bsc' })
    expect(res.status).toBe(500)
    expect(res.body.error).toMatchObject({ code: 'INTERNAL_ERROR', retryable: true })
  })

  it('缺 token → 401 INTERNAL_AUTH_MISSING', async () => {
    const res = await request(app).post('/internal/v1/llm/resolve').send({})
    expect(res.status).toBe(401)
    expect(res.body.error.code).toBe('INTERNAL_AUTH_MISSING')
  })
})

describe('POST /internal/v1/llm/daily-cap', () => {
  it('未超限 → 200 + { used, limit }', async () => {
    const res = await post('/internal/v1/llm/daily-cap', { agentId: 3, limit: 500 })
    expect(res.status).toBe(200)
    expect(res.body).toEqual({ used: 3, limit: 500 })
  })

  it('limit <= 0 → 200 null（不设上限）', async () => {
    const res = await post('/internal/v1/llm/daily-cap', { agentId: 3, limit: 0 })
    expect(res.status).toBe(200)
    expect(res.body).toBeNull()
  })

  it('非数值 limit → 400 INVALID_REQUEST', async () => {
    const res = await post('/internal/v1/llm/daily-cap', { agentId: 3, limit: 'many' })
    expect(res.status).toBe(400)
    expect(res.body.error.code).toBe('INVALID_REQUEST')
  })
})

describe('POST /internal/v1/llm/owner-key', () => {
  it('fn=hasDefaultLlmKey → 布尔值', async () => {
    const res = await post('/internal/v1/llm/owner-key', {
      fn: 'hasDefaultLlmKey',
      owner: '0xowner',
    })
    expect(res.status).toBe(200)
    expect(res.body).toBe(true)
  })

  it('fn=resolveAgentOwnerLlmKey → BYOK 凭证', async () => {
    const res = await post('/internal/v1/llm/owner-key', {
      fn: 'resolveAgentOwnerLlmKey',
      agentId: 7,
      chain: 'bsc',
    })
    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({ apiKey: 'sk-test', model: 'm' })
  })

  it('支持 args 包裹', async () => {
    const res = await post('/internal/v1/llm/owner-key', {
      fn: 'resolveAgentOwnerLlmKey',
      args: { agentId: 7, chain: 'bsc' },
    })
    expect(res.status).toBe(200)
    expect(res.body.apiKey).toBe('sk-test')
  })

  it('无默认 BYOK → 200 null（fail-closed，不返回错误）', async () => {
    const res = await post('/internal/v1/llm/owner-key', {
      fn: 'resolveAgentOwnerLlmKey',
      agentId: 0,
      chain: 'bsc',
    })
    expect(res.status).toBe(200)
    expect(res.body).toBeNull()
  })

  it('未知 fn → 400 INVALID_REQUEST', async () => {
    const res = await post('/internal/v1/llm/owner-key', { fn: 'nope' })
    expect(res.status).toBe(400)
    expect(res.body.error.code).toBe('INVALID_REQUEST')
  })

  it('缺 agentId → 400 INVALID_REQUEST', async () => {
    const res = await post('/internal/v1/llm/owner-key', {
      fn: 'resolveAgentOwnerLlmKey',
      chain: 'bsc',
    })
    expect(res.status).toBe(400)
  })
})
