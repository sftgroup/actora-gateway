// ---------------------------------------------------------------------------
// Actora Gateway — /agent/runs 调用流水落表（096）单测
// ---------------------------------------------------------------------------
// 覆盖：
//   · POST：判权通过后 startRun 落 running 行，响应头带 X-Run-Id；
//   · POST：流结束后 finishRun 回填 ok + token / 模型 / 来源 / 延迟；
//   · POST：上游拒绝时 finishRun 回填 error（带上游错误文案）；
//   · GET：本人 / 本租户可读；他人与未知 runId 一律 404。
// ---------------------------------------------------------------------------
import { describe, it, expect, beforeEach, vi } from 'vitest'
import express from 'express'
import request from 'supertest'

const mocks = vi.hoisted(() => ({
  startRun: vi.fn(async () => '11111111-1111-4111-8111-111111111111'),
  finishRun: vi.fn(async () => {}),
  getRun: vi.fn(),
  streamRun: vi.fn(),
  pipeSSE: vi.fn(),
  issueRunReceipt: vi.fn(async () => null),
}))

vi.mock('../src/services/agent-runs', () => ({
  startRun: mocks.startRun,
  finishRun: mocks.finishRun,
  getRun: mocks.getRun,
}))

vi.mock('../src/services/conversation-proxy', () => ({
  getConversationProxy: () => ({ streamRun: mocks.streamRun }),
}))

vi.mock('../src/services/sse-usage', () => ({
  pipeSSEWithUsage: mocks.pipeSSE,
}))

vi.mock('../src/shared/access-subject', () => ({
  resolveAccessSubject: (wallet: string) => (wallet || 'unknown').toLowerCase(),
}))

vi.mock('../src/services/tenant-keys', () => ({ resolveTenantKey: async () => null }))
vi.mock('../src/services/usage', () => ({ recordUsage: () => {} }))
vi.mock('../src/middleware/rate-limiter', () => ({ updateQuota: async () => {} }))
vi.mock('../src/services/chain-data-reader', () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}))
vi.mock('../src/lib/db', () => ({ getPool: () => ({ query: async () => ({ rows: [] }) }) }))

import agentRunsRouter from '../src/routes/agent-runs'

import { bindAgentAccessPort, bindAgentAuthorizationPort, bindEntitlementPort, bindReceiptsPort, bindTokenBillingPort } from '../src/shared/contracts'
import { tokenBillingPort } from '../src/services/token-credits'
bindTokenBillingPort(tokenBillingPort)
bindEntitlementPort({ hasActive: async () => true, consume: async () => true })
bindAgentAuthorizationPort({ authorize: async () => ({ allowed: true, chain: 'bsc' }) })
bindAgentAccessPort({ resolve: async () => ({ chain: 'bsc', granted: true }), canAccess: async () => true, filterAccessible: async (_s: string, c: unknown[]) => c as any })
bindReceiptsPort({
  issueRunReceipt: mocks.issueRunReceipt,
  issueA2ATaskReceipt: async () => null,
})

const WALLET = '0x1111111111111111111111111111111111111111'
const app = express()
app.use(express.json())
app.use('/api/v1/agent', (req, _res, next) => {
  ;(req as any).tenant = { id: 't-1', walletAddress: WALLET, kind: 'user' }
  next()
}, agentRunsRouter)

beforeEach(() => {
  mocks.startRun.mockClear()
  mocks.finishRun.mockClear()
  mocks.getRun.mockReset()
  mocks.streamRun.mockReset()
  mocks.pipeSSE.mockReset()
  mocks.issueRunReceipt.mockClear()

  mocks.streamRun.mockResolvedValue({ ok: true, status: 200, body: {} })
  // 默认：模拟一次完成事件 + 正常关流
  mocks.pipeSSE.mockImplementation(async (_upstream: unknown, res: any, onUsage: any) => {
    onUsage({
      totalTokens: 120,
      promptTokens: 100,
      completionTokens: 20,
      toolCalls: 2,
      model: 'deepseek-chat',
      llmSource: 'platform',
    })
    res.end()
    return {}
  })
})

describe('POST /api/v1/agent/runs — 落表', () => {
  it('落 running 行、回 X-Run-Id，并在流结束后回填 ok', async () => {
    const res = await request(app)
      .post('/api/v1/agent/runs')
      .send({ message: 'hi', agentId: 7 })

    expect(res.status).toBe(200)
    expect(res.headers['x-run-id']).toBe('11111111-1111-4111-8111-111111111111')
    expect(mocks.startRun).toHaveBeenCalledTimes(1)
    expect(mocks.startRun.mock.calls[0]![0]).toMatchObject({
      tenantId: 't-1',
      tenantAddress: WALLET,
      chain: 'bsc',
      agentId: 7,
      messageChars: 2,
    })
    expect(mocks.finishRun).toHaveBeenCalledTimes(1)
    expect(mocks.finishRun.mock.calls[0]![0]).toBe('11111111-1111-4111-8111-111111111111')
    expect(mocks.finishRun.mock.calls[0]![1]).toMatchObject({
      status: 'ok',
      llmSource: 'platform',
      model: 'deepseek-chat',
      promptTokens: 100,
      completionTokens: 20,
      totalTokens: 120,
      toolCalls: 2,
    })
  })

  it('上游拒绝 → finishRun 记 error 并带上游文案', async () => {
    mocks.streamRun.mockResolvedValue({
      ok: false,
      status: 429,
      json: async () => ({ error: 'monthly quota exceeded' }),
    })

    const res = await request(app)
      .post('/api/v1/agent/runs')
      .send({ message: 'hi', agentId: 7 })

    expect(res.status).toBe(429)
    expect(mocks.finishRun).toHaveBeenCalledTimes(1)
    expect(mocks.finishRun.mock.calls[0]![1]).toMatchObject({
      status: 'error',
      error: 'monthly quota exceeded',
    })
  })

  it('流内 error 事件（HTTP 仍 200）→ finishRun 与回执都记 error', async () => {
    mocks.pipeSSE.mockImplementation(async (_upstream: unknown, res: any) => {
      res.end()
      return { error: 'HTTP 401: Authentication Fails' }
    })

    const res = await request(app)
      .post('/api/v1/agent/runs')
      .send({ message: 'hi', agentId: 7 })

    expect(res.status).toBe(200)
    expect(mocks.finishRun).toHaveBeenCalledTimes(1)
    expect(mocks.finishRun.mock.calls[0]![1]).toMatchObject({
      status: 'error',
      error: 'HTTP 401: Authentication Fails',
      meta: { phase: 'upstream_error' },
    })
    expect(mocks.issueRunReceipt).toHaveBeenCalledTimes(1)
    expect(mocks.issueRunReceipt.mock.calls[0]![0]).toMatchObject({
      status: 'error',
      agentId: 7,
      meta: { phase: 'upstream_error' },
    })
  })
})

describe('GET /api/v1/agent/runs/:runId — 归属校验', () => {
  const base = {
    runId: '11111111-1111-4111-8111-111111111111',
    tenantId: 't-1',
    tenantAddress: WALLET,
    subject: WALLET,
    endUserId: null,
    chain: 'bsc',
    agentId: 7,
    status: 'ok',
    llmSource: 'platform',
    model: 'deepseek-chat',
    promptTokens: 1,
    completionTokens: 2,
    totalTokens: 3,
    toolCalls: 0,
    latencyMs: 88,
    messageChars: 2,
    idempotencyKey: '',
    error: '',
    startedAt: '2026-11-11T00:00:00.000Z',
    finishedAt: '2026-11-11T00:00:00.088Z',
    meta: {},
  }

  it('本人可读', async () => {
    mocks.getRun.mockResolvedValue(base)
    const res = await request(app).get(`/api/v1/agent/runs/${base.runId}`)
    expect(res.status).toBe(200)
    expect(res.body.run.runId).toBe(base.runId)
  })

  it('他人 runId → 404（不暴露存在性）', async () => {
    mocks.getRun.mockResolvedValue({ ...base, tenantId: 't-2', subject: '0x2222222222222222222222222222222222222222' })
    const res = await request(app).get(`/api/v1/agent/runs/${base.runId}`)
    expect(res.status).toBe(404)
  })

  it('未知 / 非法 runId → 404', async () => {
    mocks.getRun.mockResolvedValue(null)
    const res = await request(app).get('/api/v1/agent/runs/not-a-uuid')
    expect(res.status).toBe(404)
  })
})
