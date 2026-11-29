// ---------------------------------------------------------------------------
// Actora Gateway — /internal/v1/reputation（G5 内部契约）测试
// ---------------------------------------------------------------------------
// 覆盖验收点：链上声誉读取成功；未部署 / 超时 / RPC 失败分别映射
// 503 REPUTATION_NOT_DEPLOYED、504 REPUTATION_READ_TIMEOUT、502 REPUTATION_READ_FAILED。
// ---------------------------------------------------------------------------

import { beforeEach, describe, expect, it, vi } from 'vitest'
import express from 'express'
import request from 'supertest'

type FailReason = 'not_deployed' | 'timeout' | 'rpc_error'

const state = vi.hoisted(() => ({
  fail: null as { reason: string; message: string } | null,
  clients: [] as string[],
  oracle: { weight: 0n, settledCount: 0n },
  oracleLoose: null as null | { weight: bigint; settledCount: bigint },
  summary: null as null | { count: number; value: bigint; valueDecimals: number },
}))

vi.mock('../src/config', () => ({
  config: {
    internalApiToken: 'test-internal-token',
    orchestrateToken: 'orch-token',
    conversationServiceToken: 'conv-token',
  },
}))

vi.mock('../src/services/chain-config', () => ({
  normalizeChain: (input: unknown, fallback = 'bsc') => {
    const raw = String(input ?? '').trim().toLowerCase()
    if (!raw) return fallback
    const known = ['sepolia', 'bsc', 'ethereum', 'base']
    return known.includes(raw) ? raw : null
  },
}))

vi.mock('../src/services/reputation-chain', () => {
  class ReputationReadError extends Error {
    constructor(
      readonly reason: FailReason,
      message: string,
    ) {
      super(message)
      this.name = 'ReputationReadError'
    }
  }
  function gate(): void {
    if (state.fail) {
      throw new ReputationReadError(state.fail.reason as FailReason, state.fail.message)
    }
  }
  return {
    ReputationReadError,
    readOracleReputationStrict: async () => {
      gate()
      return state.oracle
    },
    // G-6：宽松读取，失败归一为 null（不抛）。
    readOracleReputation: async () => state.oracleLoose,
    readCanonicalClientsStrict: async () => {
      gate()
      return state.clients
    },
    readCanonicalSummaryStrict: async () => {
      gate()
      return state.summary
    },
  }
})

import router from '../src/routes/internal-reputation'

const app = express()
app.use(express.json())
app.use('/internal/v1/reputation', router)

const TOKEN = 'test-internal-token'

function get(path: string): request.Test {
  return request(app).get(`/internal/v1/reputation${path}`).set('X-Internal-Token', TOKEN)
}

beforeEach(() => {
  state.fail = null
  state.clients = []
  state.oracle = { weight: 0n, settledCount: 0n }
  state.oracleLoose = null
  state.summary = null
})

describe('internal reputation — 鉴权', () => {
  it('缺少令牌 → 401 INTERNAL_AUTH_MISSING', async () => {
    const res = await request(app).get('/internal/v1/reputation/oracle?chain=bsc&agentId=7')
    expect(res.status).toBe(401)
    expect(res.body.error.code).toBe('INTERNAL_AUTH_MISSING')
  })
})

describe('internal reputation — 参数校验', () => {
  it('非法 chain → 400 INVALID_REQUEST', async () => {
    const res = await get('/oracle?chain=unknown-chain&agentId=7')
    expect(res.status).toBe(400)
    expect(res.body.error.code).toBe('INVALID_REQUEST')
  })

  it('非法 agentId → 400 INVALID_REQUEST', async () => {
    const res = await get('/oracle?chain=bsc&agentId=-1')
    expect(res.status).toBe(400)
    expect(res.body.error.code).toBe('INVALID_REQUEST')
  })

  it('缺少 chain 不回落默认链 → 400 INVALID_REQUEST', async () => {
    const res = await get('/oracle?agentId=7')
    expect(res.status).toBe(400)
    expect(res.body.error.code).toBe('INVALID_REQUEST')
  })

  it('clientAddresses 超过 50 条 → 400 INVALID_REQUEST', async () => {
    const many = Array.from(
      { length: 51 },
      (_, i) => `0x${i.toString(16).padStart(40, '0')}`,
    ).join(',')
    const res = await get(`/summary?chain=bsc&agentId=7&clientAddresses=${many}`)
    expect(res.status).toBe(400)
    expect(res.body.error.code).toBe('INVALID_REQUEST')
    expect(res.body.error.message).toBe('too many client addresses (max 50)')
  })
})

describe('internal reputation — oracle', () => {
  it('读取成功返回字符串化数值', async () => {
    state.oracle = { weight: 12345678901234567890n, settledCount: 42n }
    const res = await get('/oracle?chain=bsc&agentId=7')
    expect(res.status).toBe(200)
    expect(res.body).toEqual({
      chain: 'bsc',
      agentId: 7,
      weight: '12345678901234567890',
      settledCount: '42',
    })
  })

  it('未部署 → 503 REPUTATION_NOT_DEPLOYED', async () => {
    state.fail = { reason: 'not_deployed', message: 'oracle not configured' }
    const res = await get('/oracle?chain=bsc&agentId=7')
    expect(res.status).toBe(503)
    expect(res.body.error.code).toBe('REPUTATION_NOT_DEPLOYED')
    expect(res.body.error.retryable).toBe(false)
  })

  it('超时 → 504 REPUTATION_READ_TIMEOUT', async () => {
    state.fail = { reason: 'timeout', message: 'read timed out after 3000ms' }
    const res = await get('/oracle?chain=bsc&agentId=7')
    expect(res.status).toBe(504)
    expect(res.body.error.code).toBe('REPUTATION_READ_TIMEOUT')
    expect(res.body.error.retryable).toBe(true)
  })

  it('RPC 失败 → 502 REPUTATION_READ_FAILED', async () => {
    state.fail = { reason: 'rpc_error', message: 'rpc unreachable' }
    const res = await get('/oracle?chain=bsc&agentId=7')
    expect(res.status).toBe(502)
    expect(res.body.error.code).toBe('REPUTATION_READ_FAILED')
    expect(res.body.error.retryable).toBe(true)
  })
})

describe('internal reputation — clients / summary', () => {
  it('clients 空列表是合法结果', async () => {
    const res = await get('/clients?chain=bsc&agentId=7')
    expect(res.status).toBe(200)
    expect(res.body.clients).toEqual([])
  })

  it('summary 缺省 clientAddresses 时先读 clients', async () => {
    state.clients = ['0x00000000000000000000000000000000000000ab']
    state.summary = { count: 3, value: 1500n, valueDecimals: 2 }
    const res = await get('/summary?chain=bsc&agentId=7')
    expect(res.status).toBe(200)
    expect(res.body.clients).toEqual(state.clients)
    expect(res.body.summary).toEqual({ count: 3, value: '1500', valueDecimals: 2 })
  })

  it('summary 支持显式 clientAddresses 并返回 null 汇总', async () => {
    state.summary = null
    const res = await get(
      '/summary?chain=bsc&agentId=7&clientAddresses=0x00000000000000000000000000000000000000ab',
    )
    expect(res.status).toBe(200)
    expect(res.body.clients).toEqual(['0x00000000000000000000000000000000000000ab'])
    expect(res.body.summary).toBeNull()
  })

  it('非法 clientAddresses → 400 INVALID_REQUEST', async () => {
    const res = await get('/summary?chain=bsc&agentId=7&clientAddresses=not-an-address')
    expect(res.status).toBe(400)
    expect(res.body.error.code).toBe('INVALID_REQUEST')
    expect(res.body.error.message).toBe('invalid address')
  })

  it('summary 读链失败同样映射明确错误码', async () => {
    state.fail = { reason: 'timeout', message: 'read timed out after 3000ms' }
    const res = await get(
      '/summary?chain=bsc&agentId=7&clientAddresses=0x00000000000000000000000000000000000000ab',
    )
    expect(res.status).toBe(504)
    expect(res.body.error.code).toBe('REPUTATION_READ_TIMEOUT')
  })
})

describe('internal reputation — oracle-read（G-6 宽松读取）', () => {
  function postRead(body: unknown): request.Test {
    return request(app)
      .post('/internal/v1/reputation/oracle-read')
      .set('X-Internal-Token', TOKEN)
      .send(body as object)
  }

  it('有数据 → 字符串化 reputation', async () => {
    state.oracleLoose = { weight: 5n, settledCount: 2n }
    const res = await postRead({ chain: 'bsc', agentId: 7 })
    expect(res.status).toBe(200)
    expect(res.body).toEqual({ chain: 'bsc', agentId: 7, reputation: { weight: '5', settledCount: '2' } })
  })

  it('无数据 / 链读失败 → reputation:null（不报 5xx）', async () => {
    state.oracleLoose = null
    const res = await postRead({ chain: 'bsc', agentId: 7 })
    expect(res.status).toBe(200)
    expect(res.body.reputation).toBeNull()
  })

  it('缺 chain → 400（不回落默认链）', async () => {
    const res = await postRead({ agentId: 7 })
    expect(res.status).toBe(400)
    expect(res.body.error.code).toBe('INVALID_REQUEST')
  })

  it('非法 agentId → 400', async () => {
    const res = await postRead({ chain: 'bsc', agentId: -1 })
    expect(res.status).toBe(400)
    expect(res.body.error.code).toBe('INVALID_REQUEST')
  })
})
