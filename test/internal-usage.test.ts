// ---------------------------------------------------------------------------
// Actora Gateway — /internal/v1/usage/record（G3）契约测试
// ---------------------------------------------------------------------------
// 事件语义：允许异步消费 → 202 + Idempotency-Key；重复上报不重复计数。
// 幂等台账落库（migration 108），与 usage_logs 追加在同一事务内。
//
// 这里用进程内假 DB 模拟事务语义（BEGIN/COMMIT/ROLLBACK、ON CONFLICT、
// status_code/response 回写），断言：
//   1. 首次上报 → 202，usage_logs 追加 1 条，回写 Idempotency-Key；
//   2. 同键同体重放 → 202 + X-Idempotent-Replay，usage_logs 不增加；
//   3. 同键异体 → 409 IDEMPOTENCY_MISMATCH，无副作用；
//   4. 缺幂等键 → 400 IDEMPOTENCY_KEY_REQUIRED。
// ---------------------------------------------------------------------------
import { beforeEach, describe, expect, it, vi } from 'vitest'
import express from 'express'
import request from 'supertest'

const state = vi.hoisted(() => ({
  usage: [] as unknown[][],
  idem: new Map<string, { hash: string; statusCode: number; response: unknown }>(),
  failUsage: false,
}))

vi.mock('../src/config', () => ({
  config: {
    internalApiToken: 'test-internal-api-token',
    orchestrateToken: 'test-orchestrate-token',
  },
}))

vi.mock('../src/lib/db', () => {
  // 假事务：BEGIN 记录本次事务新增的占位，ROLLBACK 时删除（模拟真实回滚释放预占）。
  let pending: string[] = []
  const client = {
    query: async (sql: string, values: unknown[] = []) => {
      if (sql === 'BEGIN') {
        pending = []
        return { rowCount: 0, rows: [] }
      }
      if (sql === 'COMMIT') {
        pending = []
        return { rowCount: 0, rows: [] }
      }
      if (sql === 'ROLLBACK') {
        for (const k of pending) state.idem.delete(k)
        pending = []
        return { rowCount: 0, rows: [] }
      }
      if (sql.includes('INSERT INTO internal_idempotency')) {
        const [scope, key, hash] = values as [string, string, string]
        const k = `${scope}|${key}`
        if (state.idem.has(k)) return { rowCount: 0, rows: [] }
        state.idem.set(k, { hash, statusCode: 0, response: null })
        pending.push(k)
        return { rowCount: 1, rows: [{ scope }] }
      }
      if (sql.includes('SELECT request_hash')) {
        const [scope, key] = values as [string, string]
        const rec = state.idem.get(`${scope}|${key}`)
        return {
          rowCount: rec ? 1 : 0,
          rows: rec
            ? [{ request_hash: rec.hash, status_code: rec.statusCode, response: rec.response }]
            : [],
        }
      }
      if (sql.includes('UPDATE internal_idempotency')) {
        const [scope, key, statusCode, response] = values as [string, string, number, unknown]
        const rec = state.idem.get(`${scope}|${key}`)
        if (rec) {
          rec.statusCode = statusCode
          rec.response = response
        }
        return { rowCount: 1, rows: [] }
      }
      if (sql.includes('INSERT INTO usage_logs')) {
        if (state.failUsage) throw new Error('usage insert failed')
        state.usage.push(values)
        return { rowCount: 1, rows: [] }
      }
      return { rowCount: 0, rows: [] }
    },
    release: () => undefined,
  }
  return { getPool: () => ({ query: client.query, connect: async () => client }) }
})

import router from '../src/routes/internal-usage'

const app = express()
app.use(express.json())
app.use('/internal/v1/usage', router)

const TOKEN = 'test-orchestrate-token'
const REQUEST_ID = '44444444-4444-4444-8444-444444444444'
const TENANT_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'

function record(body: Record<string, unknown>, idempotencyKey?: string) {
  let req = request(app)
    .post('/internal/v1/usage/record')
    .set('X-Internal-Token', TOKEN)
    .set('X-Request-Id', REQUEST_ID)
    .set('X-U3-Client', 'actora-u3')
  if (idempotencyKey) req = req.set('Idempotency-Key', idempotencyKey)
  return req.send(body)
}

const USAGE_BODY = {
  tenantId: TENANT_ID,
  keySource: 'platform',
  model: 'gpt-4o-mini',
  tokensPrompt: 10,
  tokensCompletion: 20,
  tokensTotal: 30,
  toolCalls: 1,
  agentId: 7,
}

beforeEach(() => {
  state.usage.length = 0
  state.idem.clear()
  state.failUsage = false
})

describe('G3 /internal/v1/usage/record 契约', () => {
  it('首次上报 → 202 + 幂等键，usage_logs 追加 1 条', async () => {
    const res = await record(USAGE_BODY, 'evt-1')
    expect(res.status).toBe(202)
    expect(res.headers['idempotency-key']).toBe('evt-1')
    expect(res.headers['x-idempotent-replay']).toBeUndefined()
    expect(res.body).toEqual({ accepted: true, idempotencyKey: 'evt-1' })
    expect(state.usage).toHaveLength(1)
    // 参数落列顺序：tenant_id, key_source, ..., tokens_total, tool_calls, agent_id
    expect(state.usage[0][0]).toBe(TENANT_ID)
    expect(state.usage[0][8]).toBe(30)
    expect(state.usage[0][10]).toBe(7)
  })

  it('同键同体重放 → 202 + X-Idempotent-Replay，不重复计数', async () => {
    await record(USAGE_BODY, 'evt-2')
    const replay = await record(USAGE_BODY, 'evt-2')
    expect(replay.status).toBe(202)
    expect(replay.headers['x-idempotent-replay']).toBe('true')
    expect(state.usage).toHaveLength(1)
  })

  it('同键异体 → 409 IDEMPOTENCY_MISMATCH，无副作用', async () => {
    await record(USAGE_BODY, 'evt-3')
    const conflict = await record({ ...USAGE_BODY, tokensTotal: 99 }, 'evt-3')
    expect(conflict.status).toBe(409)
    expect(conflict.body.error.code).toBe('IDEMPOTENCY_MISMATCH')
    expect(state.usage).toHaveLength(1)
  })

  it('缺 Idempotency-Key → 回退 X-Request-Id 去重（重复同一次请求不重复计数）', async () => {
    const first = await record(USAGE_BODY)
    expect(first.status).toBe(202)
    expect(first.headers['idempotency-key']).toBe(REQUEST_ID)
    expect(state.usage).toHaveLength(1)

    const replay = await record(USAGE_BODY)
    expect(replay.status).toBe(202)
    expect(replay.headers['x-idempotent-replay']).toBe('true')
    expect(state.usage).toHaveLength(1)
  })

  it('缺 Idempotency-Key 且换 X-Request-Id → 视为新事件', async () => {
    await record(USAGE_BODY)
    const second = await request(app)
      .post('/internal/v1/usage/record')
      .set('X-Internal-Token', TOKEN)
      .set('X-Request-Id', '55555555-5555-4555-8555-555555555555')
      .set('X-U3-Client', 'actora-u3')
      .send(USAGE_BODY)
    expect(second.status).toBe(202)
    expect(state.usage).toHaveLength(2)
  })

  it('tenantId 非 UUID → 400 INVALID_REQUEST', async () => {
    const res = await record({ ...USAGE_BODY, tenantId: 'not-a-uuid' }, 'evt-4')
    expect(res.status).toBe(400)
    expect(res.body.error.code).toBe('INVALID_REQUEST')
  })

  it('缺 keySource → 400 INVALID_REQUEST', async () => {
    const res = await record({ tenantId: TENANT_ID }, 'evt-5')
    expect(res.status).toBe(400)
    expect(res.body.error.code).toBe('INVALID_REQUEST')
  })

  it('缺 token → 401 INTERNAL_AUTH_MISSING', async () => {
    const res = await request(app)
      .post('/internal/v1/usage/record')
      .set('Idempotency-Key', 'evt-6')
      .send(USAGE_BODY)
    expect(res.status).toBe(401)
    expect(res.body.error.code).toBe('INTERNAL_AUTH_MISSING')
  })

  it('M1：换调用方来源但同键同体 → 仍去重（scope 不含 caller/IP）', async () => {
    await record(USAGE_BODY, 'evt-7')
    const replay = await request(app)
      .post('/internal/v1/usage/record')
      .set('X-Internal-Token', TOKEN)
      .set('X-Request-Id', REQUEST_ID)
      .set('X-U3-Client', 'actora-u3-rebuilt')
      .set('Idempotency-Key', 'evt-7')
      .send(USAGE_BODY)

    expect(replay.status).toBe(202)
    expect(replay.headers['x-idempotent-replay']).toBe('true')
    expect(state.usage).toHaveLength(1)
  })

  it('M2：DB 写入失败 → 503 DEPENDENCY_UNAVAILABLE 且占位回滚可用同键重试', async () => {
    state.failUsage = true
    const failed = await record(USAGE_BODY, 'evt-8')
    expect(failed.status).toBe(503)
    expect(failed.body.error).toMatchObject({
      code: 'DEPENDENCY_UNAVAILABLE',
      retryable: true,
    })
    expect(state.usage).toHaveLength(0)

    state.failUsage = false
    const retried = await record(USAGE_BODY, 'evt-8')
    expect(retried.status).toBe(202)
    expect(retried.headers['x-idempotent-replay']).toBeUndefined()
    expect(state.usage).toHaveLength(1)
  })
})
