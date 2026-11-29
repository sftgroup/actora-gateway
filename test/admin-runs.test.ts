// ---------------------------------------------------------------------------
// Actora Gateway — Admin /runs 调用流水列表（096）单测
// ---------------------------------------------------------------------------
// 覆盖：鉴权、过滤条件落 SQL、分页参数、非法参数 400、返回字段映射。
// ---------------------------------------------------------------------------
import { describe, it, expect, beforeEach, vi } from 'vitest'
import express from 'express'
import request from 'supertest'

const queryMock = vi.hoisted(() => vi.fn())

vi.mock('../src/lib/db', () => ({ getPool: () => ({ query: queryMock }) }))
vi.mock('../src/services/chain-data-reader', () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}))

import { adminAuth } from '../src/middleware/adminAuth'
import adminRunsRouter from '../src/routes/admin-runs'

const ADMIN_KEY = 'test-admin-key'
const AUTH = { 'X-Admin-Key': ADMIN_KEY }

const app = express()
app.use(express.json())
app.use('/api/v1/admin', adminAuth, adminRunsRouter)

const row = {
  run_id: '11111111-1111-4111-8111-111111111111',
  tenant_id: 't-1',
  tenant_address: '0xabc',
  subject: '0xabc',
  end_user_id: null,
  chain: 'bsc',
  agent_id: 7,
  status: 'error',
  llm_source: 'byok',
  model: 'deepseek-chat',
  prompt_tokens: 10,
  completion_tokens: 5,
  total_tokens: 15,
  tool_calls: 1,
  latency_ms: 1200,
  message_chars: 30,
  idempotency_key: '',
  error: 'boom',
  started_at: new Date('2026-11-11T00:00:00Z'),
  finished_at: new Date('2026-11-11T00:00:01Z'),
  meta: {},
  total: '1',
}

beforeEach(() => {
  process.env.ADMIN_KEY = ADMIN_KEY
  queryMock.mockReset()
  queryMock.mockResolvedValue({ rows: [row] })
})

describe('GET /api/v1/admin/runs', () => {
  it('无 admin key → 401 且不查库', async () => {
    const res = await request(app).get('/api/v1/admin/runs')
    expect(res.status).toBe(401)
    expect(queryMock).not.toHaveBeenCalled()
  })

  it('按 status / chain / agentId / subject 过滤并分页', async () => {
    const res = await request(app)
      .get('/api/v1/admin/runs')
      .query({ status: 'error', chain: 'bsc', agentId: '7', subject: '0xABC', limit: '20', offset: '40' })
      .set(AUTH)

    expect(res.status).toBe(200)
    const [sql, params] = queryMock.mock.calls[0]!
    expect(String(sql)).toContain('FROM agent_runs')
    expect(String(sql)).toContain('status =')
    expect(String(sql)).toContain('chain =')
    expect(String(sql)).toContain('agent_id =')
    expect(String(sql)).toContain('LOWER(subject) =')
    expect(String(sql)).toContain('LIMIT')
    // subject 统一小写；limit / offset 追加在过滤参数之后
    expect(params).toEqual(['0xabc', 'bsc', 7, 'error', 20, 40])

    expect(res.body.total).toBe(1)
    expect(res.body.runs[0]).toMatchObject({
      runId: row.run_id,
      status: 'error',
      llmSource: 'byok',
      totalTokens: 15,
      latencyMs: 1200,
      error: 'boom',
      finishedAt: '2026-11-11T00:00:01.000Z',
    })
  })

  it('无过滤条件时返回最近一页', async () => {
    const res = await request(app).get('/api/v1/admin/runs').set(AUTH)
    expect(res.status).toBe(200)
    const [sql, params] = queryMock.mock.calls[0]!
    expect(String(sql)).not.toContain('WHERE')
    expect(params).toEqual([50, 0])
  })

  it('非法参数 → 400', async () => {
    const cases = [
      { status: 'done' },
      { chain: 'solana' },
      { agentId: 'abc' },
      { from: 'not-a-date' },
    ]
    for (const q of cases) {
      const res = await request(app).get('/api/v1/admin/runs').query(q).set(AUTH)
      expect(res.status).toBe(400)
    }
    expect(queryMock).not.toHaveBeenCalled()
  })
})
