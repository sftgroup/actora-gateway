// ---------------------------------------------------------------------------
// Actora Gateway — Admin entitlements 写入口单测（073）
// ---------------------------------------------------------------------------
// 覆盖：
//   · 鉴权：无 / 错误 admin key → 401，不查库；
//   · 发放：单条与批量（去重 + 空 subject 记 failed），参数落库正确；
//   · 校验：source / expiresAt / agentId / 批量上限；
//   · 列表：必须至少一个过滤条件；activeOnly 追加「未撤销且未过期」；
//   · 撤销：按条件软删，返回受影响行数。
// ---------------------------------------------------------------------------
import { describe, it, expect, beforeEach, vi } from 'vitest'
import express from 'express'
import request from 'supertest'

const queryMock = vi.hoisted(() => vi.fn())

vi.mock('../src/lib/db', () => ({
  getPool: () => ({ query: queryMock }),
}))

vi.mock('../src/services/chain-data-reader', () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}))

import { adminAuth } from '../src/middleware/adminAuth'
import entitlementsRouter from '../src/routes/admin-entitlements'

const app = express()
app.use(express.json())
app.use('/api/v1/admin', adminAuth, entitlementsRouter)

const ADMIN_KEY = 'test-admin-key'
const AUTH = { 'X-Admin-Key': ADMIN_KEY }

beforeEach(() => {
  process.env.ADMIN_KEY = ADMIN_KEY
  queryMock.mockReset()
  queryMock.mockResolvedValue({ rows: [], rowCount: 0 })
})

describe('鉴权', () => {
  it('无 admin key → 401，不查库', async () => {
    const res = await request(app).get('/api/v1/admin/entitlements?agentId=7')

    expect(res.status).toBe(401)
    expect(queryMock).not.toHaveBeenCalled()
  })

  it('错误 admin key → 401', async () => {
    const res = await request(app)
      .post('/api/v1/admin/entitlements')
      .set('X-Admin-Key', 'wrong')
      .send({ agentId: 7, source: 'manual', subject: '0xabc' })

    expect(res.status).toBe(401)
    expect(queryMock).not.toHaveBeenCalled()
  })
})

describe('POST /entitlements — 发放', () => {
  it('单条：chain 缺省 central，subject 转小写，metadata 落 JSON', async () => {
    const res = await request(app)
      .post('/api/v1/admin/entitlements')
      .set(AUTH)
      .send({
        agentId: -2,
        source: 'free_quota',
        subject: '0xABC',
        reference: 'batch-1',
        expiresAt: '2026-11-30T00:00:00.000Z',
        metadata: { note: '试用 7 天' },
      })

    expect(res.status).toBe(200)
    expect(res.body).toEqual({ granted: ['0xabc'], failed: [] })

    const [sql, params] = queryMock.mock.calls[0]
    expect(String(sql)).toContain('INSERT INTO entitlements')
    expect(params.slice(0, 5)).toEqual(['central', -2, '0xabc', 'free_quota', 'batch-1'])
    expect((params[5] as Date).toISOString()).toBe('2026-11-30T00:00:00.000Z')
    expect(params[6]).toBeNull() // 078：未传 quota → null（不限次）
    expect(JSON.parse(params[7] as string)).toEqual({ note: '试用 7 天' })
  })

  it('批量：去重 + 空 subject 记 failed，不中断整批', async () => {
    const res = await request(app)
      .post('/api/v1/admin/entitlements')
      .set(AUTH)
      .send({
        chain: 'bsc',
        agentId: 7,
        source: 'manual',
        subjects: ['0xA', '0xa', '  ', '0xb'],
      })

    expect(res.status).toBe(200)
    expect(res.body.granted).toEqual(['0xa', '0xb'])
    expect(res.body.failed).toEqual([{ subject: '  ', error: 'EMPTY_SUBJECT' }])
    // 两次 INSERT（去重后）
    expect(queryMock).toHaveBeenCalledTimes(2)
  })

  it('单条失败不影响其它（DB 抛错只记 failed）', async () => {
    queryMock
      .mockResolvedValueOnce({ rows: [], rowCount: 1 })
      .mockRejectedValueOnce(new Error('unique violation'))

    const res = await request(app)
      .post('/api/v1/admin/entitlements')
      .set(AUTH)
      .send({ agentId: 7, source: 'manual', subjects: ['0xa', '0xb'] })

    expect(res.status).toBe(200)
    expect(res.body.granted).toEqual(['0xa'])
    expect(res.body.failed).toEqual([{ subject: '0xb', error: 'unique violation' }])
  })

  it('非法 source → 400，不查库', async () => {
    const res = await request(app)
      .post('/api/v1/admin/entitlements')
      .set(AUTH)
      .send({ agentId: 7, source: 'onchain', subject: '0xa' })

    expect(res.status).toBe(400)
    expect(res.body.error).toBe('INVALID_SOURCE')
    expect(queryMock).not.toHaveBeenCalled()
  })

  it('缺 subject / subjects → 400', async () => {
    const res = await request(app)
      .post('/api/v1/admin/entitlements')
      .set(AUTH)
      .send({ agentId: 7, source: 'manual' })

    expect(res.status).toBe(400)
    expect(res.body.error).toBe('SUBJECT_REQUIRED')
  })

  it('超过批量上限 → 400', async () => {
    const res = await request(app)
      .post('/api/v1/admin/entitlements')
      .set(AUTH)
      .send({
        agentId: 7,
        source: 'manual',
        subjects: Array.from({ length: 201 }, (_, i) => `0x${i}`),
      })

    expect(res.status).toBe(400)
    expect(res.body.error).toBe('BATCH_TOO_LARGE')
  })

  it('非法 expiresAt / chain / agentId → 400', async () => {
    const badDate = await request(app)
      .post('/api/v1/admin/entitlements')
      .set(AUTH)
      .send({ agentId: 7, source: 'manual', subject: '0xa', expiresAt: 'not-a-date' })
    expect(badDate.status).toBe(400)
    expect(badDate.body.error).toBe('INVALID_EXPIRES_AT')

    const badChain = await request(app)
      .post('/api/v1/admin/entitlements')
      .set(AUTH)
      .send({ agentId: 7, chain: 'solana', source: 'manual', subject: '0xa' })
    expect(badChain.status).toBe(400)
    expect(badChain.body.error).toBe('INVALID_CHAIN')

    const badId = await request(app)
      .post('/api/v1/admin/entitlements')
      .set(AUTH)
      .send({ agentId: 1.5, source: 'manual', subject: '0xa' })
    expect(badId.status).toBe(400)
    expect(badId.body.error).toBe('INVALID_AGENT_ID')
  })
})

describe('GET /entitlements — 列表', () => {
  it('无任何过滤条件 → 400，不查库', async () => {
    const res = await request(app).get('/api/v1/admin/entitlements').set(AUTH)

    expect(res.status).toBe(400)
    expect(res.body.error).toBe('FILTER_REQUIRED')
    expect(queryMock).not.toHaveBeenCalled()
  })

  it('agentId + activeOnly → 追加活跃条件并限制条数', async () => {
    queryMock.mockResolvedValue({ rows: [{ id: 'e1' }], rowCount: 1 })

    const res = await request(app)
      .get('/api/v1/admin/entitlements?agentId=7&activeOnly=true')
      .set(AUTH)

    expect(res.status).toBe(200)
    expect(res.body.count).toBe(1)
    const [sql, params] = queryMock.mock.calls[0]
    expect(String(sql)).toContain('revoked_at IS NULL')
    expect(String(sql)).toContain('expires_at > NOW()')
    expect(params).toEqual([7, 100])
  })

  it('chain + subject → 参数按顺序绑定', async () => {
    const res = await request(app)
      .get('/api/v1/admin/entitlements?chain=central&subject=0xABC')
      .set(AUTH)

    expect(res.status).toBe(200)
    const [, params] = queryMock.mock.calls[0]
    expect(params).toEqual(['central', '0xabc', 100])
  })
})

describe('POST /entitlements/revoke — 撤销', () => {
  it('按 agentId + subject 软删，返回影响行数', async () => {
    queryMock.mockResolvedValue({ rows: [], rowCount: 2 })

    const res = await request(app)
      .post('/api/v1/admin/entitlements/revoke')
      .set(AUTH)
      .send({ agentId: 7, subject: '0xABC' })

    expect(res.status).toBe(200)
    expect(res.body.revoked).toBe(2)
    const [sql, params] = queryMock.mock.calls[0]
    expect(String(sql)).toContain('SET revoked_at = NOW()')
    expect(params).toEqual(['central', 7, '0xabc'])
  })

  it('不带收窄条件 → 撤销该 agent 全部授权（仍返回行数）', async () => {
    queryMock.mockResolvedValue({ rows: [], rowCount: 5 })

    const res = await request(app)
      .post('/api/v1/admin/entitlements/revoke')
      .set(AUTH)
      .send({ agentId: -2 })

    expect(res.status).toBe(200)
    expect(res.body.revoked).toBe(5)
  })
})
