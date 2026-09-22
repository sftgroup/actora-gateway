// Actora Gateway — /agent/runs x402 gating scope unit tests.
// Regression for the AITRADER_AGENT_RUNS_402_REQ issue: the x402 pay-per-request
// gate must apply ONLY to conversations targeting an UNSUBSCRIBED agent
// (hasAgentId && !hasInline && no subscription). Pure-inline requests and
// subscribed/owned-agent conversations must never be 402'd or charged.
import { describe, it, expect, beforeEach, vi } from 'vitest'
import express from 'express'
import request from 'supertest'

const state = vi.hoisted(() => ({
  config: { masterEncryptionKey: 'test-key' },
  canAccess: true,
  x402Enabled: true,
  x402Paid: false,
  x402SatisfiedCalls: 0,
  canAccessAgent: vi.fn(async () => state.canAccess),
}))

vi.mock('../src/config', () => ({ config: state.config }))
vi.mock('../src/lib/db', () => ({ getPool: () => ({ query: async () => ({ rows: [] }) }) }))
vi.mock('../src/lib/crypto', () => ({ decryptApiKey: (k: string) => k }))
vi.mock('../src/services/agent-access', () => ({
  canAccessAgent: state.canAccessAgent,
  resolveAgentAccess: async () => ({ chain: 'oxachain', granted: state.canAccess }),
  resolveAccessSubject: (wallet: string, _kind?: string, endUserId?: string) =>
    endUserId && /^0x[0-9a-fA-F]{40}$/.test(endUserId) ? endUserId.toLowerCase() : wallet || 'unknown',
}))
vi.mock('../src/services/x402', () => ({
  x402Available: vi.fn(() => state.x402Enabled),
  x402Satisfied: vi.fn(async (_req: any, res: any) => {
    state.x402SatisfiedCalls += 1
    if (!state.x402Paid) {
      res.status(402).json({ error: 'Payment required' })
      return false
    }
    return true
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
  state.x402Enabled = true
  state.x402Paid = false
  state.x402SatisfiedCalls = 0
  state.canAccessAgent.mockClear()
})

describe('POST /api/v1/agent/runs — x402 gating scope', () => {
  it('pure inline (no agentId) never consults x402, even when enabled', async () => {
    const res = await request(app)
      .post('/api/v1/agent/runs')
      .send({ message: 'hi', prompt: 'You are a helper', skills: [] })
    expect(res.status).toBe(200)
    expect(state.x402SatisfiedCalls).toBe(0)
    expect(state.canAccessAgent).not.toHaveBeenCalled()
  })

  it('subscribed agent → passes through, x402 never consulted', async () => {
    state.canAccess = true
    const res = await request(app)
      .post('/api/v1/agent/runs')
      .send({ message: 'hi', agentId: 1 })
    expect(res.status).toBe(200)
    expect(state.x402SatisfiedCalls).toBe(0)
  })

  it('unsubscribed agent + x402 enabled + no balance → 402 (intended pay-per-request)', async () => {
    state.canAccess = false
    state.x402Paid = false
    const res = await request(app)
      .post('/api/v1/agent/runs')
      .send({ message: 'hi', agentId: 1 })
    expect(res.status).toBe(402)
    expect(state.x402SatisfiedCalls).toBe(1)
  })

  it('unsubscribed agent + x402 enabled + paid → passes through', async () => {
    state.canAccess = false
    state.x402Paid = true
    const res = await request(app)
      .post('/api/v1/agent/runs')
      .send({ message: 'hi', agentId: 1 })
    expect(res.status).toBe(200)
    expect(state.x402SatisfiedCalls).toBe(1)
  })

  it('unsubscribed agent + x402 disabled → 403 (unchanged)', async () => {
    state.canAccess = false
    state.x402Enabled = false
    const res = await request(app)
      .post('/api/v1/agent/runs')
      .send({ message: 'hi', agentId: 1 })
    expect(res.status).toBe(403)
    expect(res.body.code).toBe('AGENT_ACCESS_DENIED')
    expect(state.x402SatisfiedCalls).toBe(0)
  })
})
