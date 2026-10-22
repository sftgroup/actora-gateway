// Actora Gateway — /agent/runs 按次付费门禁范围单元测试。
// 口径：按次付费只对「未订阅的 agent 会话」生效（hasAgentId && !hasInline && 无订阅）。
// 纯 inline 请求与已订阅/自有 agent 会话绝不收费、绝不 402。
// 未订阅时由 canAccessAgentOrPay 用 session key 凭证完成支付（预充值余额已下线）。
import { describe, it, expect, beforeEach, vi } from 'vitest'
import express from 'express'
import request from 'supertest'

const state = vi.hoisted(() => ({
  config: { masterEncryptionKey: 'test-key' },
  canAccess: true,
  payCalls: 0,
  payResult: { allowed: false, mode: 'denied', amountWei: '0' } as Record<string, unknown>,
}))

vi.mock('../src/config', () => ({ config: state.config }))
vi.mock('../src/lib/db', () => ({ getPool: () => ({ query: async () => ({ rows: [] }) }) }))
vi.mock('../src/lib/crypto', () => ({ decryptApiKey: (k: string) => k }))
vi.mock('../src/services/agent-access', () => ({
  resolveAgentAccess: async () => ({ chain: 'bsc', granted: state.canAccess }),
  resolveAccessSubject: (wallet: string, _kind?: string, endUserId?: string) =>
    endUserId && /^0x[0-9a-fA-F]{40}$/.test(endUserId) ? endUserId.toLowerCase() : wallet || 'unknown',
}))
vi.mock('../src/services/agent-access-pay', () => ({
  canAccessAgentOrPay: vi.fn(async () => {
    state.payCalls += 1
    return state.payResult
  }),
}))
vi.mock('../src/services/conversation-proxy', () => ({
  getConversationProxy: () => ({
    streamRun: async () => ({ ok: true, status: 200, body: null }),
  }),
}))
vi.mock('../src/services/sse-usage', () => ({
  pipeSSEWithUsage: async (_upstream: unknown, res: any) => { res.end() },
}))
vi.mock('../src/middleware/rate-limiter', () => ({ updateQuota: async () => {} }))
vi.mock('../src/services/usage', () => ({ recordUsage: () => {} }))
vi.mock('../src/services/chain-data-reader', () => ({ log: { error: vi.fn(), warn: vi.fn(), info: vi.fn() } }))

import agentRunsRouter from '../src/routes/agent-runs'

const app = express()
app.use(express.json())
// Mock auth: inject a partner tenant context (wallet + kind) like the real guard.
app.use('/api/v1/agent', (req, _res, next) => {
  ;(req as any).tenant = { id: 't-1', walletAddress: '0x1111111111111111111111111111111111111111', kind: 'partner' }
  next()
}, agentRunsRouter)

beforeEach(() => {
  state.canAccess = true
  state.payCalls = 0
  state.payResult = { allowed: false, mode: 'denied', amountWei: '0' }
})

describe('POST /api/v1/agent/runs — 按次付费门禁范围', () => {
  it('纯 inline（无 agentId）不触发付费判定', async () => {
    const res = await request(app)
      .post('/api/v1/agent/runs')
      .send({ message: 'hi', prompt: 'You are a helper', skills: [] })
    expect(res.status).toBe(200)
    expect(state.payCalls).toBe(0)
  })

  it('已订阅 agent → 直接放行，不触发付费判定', async () => {
    state.canAccess = true
    const res = await request(app)
      .post('/api/v1/agent/runs')
      .send({ message: 'hi', agentId: 1 })
    expect(res.status).toBe(200)
    expect(state.payCalls).toBe(0)
  })

  it('未订阅 + 无 session 授权 → 402（带 payment 要求）', async () => {
    state.canAccess = false
    state.payResult = {
      allowed: false,
      mode: 'denied',
      amountWei: '0',
      insufficient: true,
      payment: { payTo: '0xpayee', priceWei: '1000' },
      reason: '未授权：请先创建受花费策略约束的 session key',
      spendCode: 'NO_SESSION_AUTH',
    }
    const res = await request(app)
      .post('/api/v1/agent/runs')
      .send({ message: 'hi', agentId: 1 })
    expect(res.status).toBe(402)
    expect(res.body.code).toBe('NO_SESSION_AUTH')
    expect(res.body.payment).toEqual({ payTo: '0xpayee', priceWei: '1000' })
    expect(state.payCalls).toBe(1)
  })

  it('未订阅 + session key 签付成功 → 放行', async () => {
    state.canAccess = false
    state.payResult = {
      allowed: true,
      mode: 'pay-per-call',
      amountWei: '1000',
      credential: { txHash: '0xtx', userOpHash: '0xuserop' },
    }
    const res = await request(app)
      .post('/api/v1/agent/runs')
      .send({ message: 'hi', agentId: 1 })
    expect(res.status).toBe(200)
    expect(state.payCalls).toBe(1)
  })

  it('未订阅 + 无可用付费 rail → 403', async () => {
    state.canAccess = false
    state.payResult = { allowed: false, mode: 'denied', amountWei: '0', reason: 'unknown subscriber' }
    const res = await request(app)
      .post('/api/v1/agent/runs')
      .send({ message: 'hi', agentId: 1 })
    expect(res.status).toBe(403)
    expect(res.body.code).toBe('AGENT_ACCESS_DENIED')
  })
})
