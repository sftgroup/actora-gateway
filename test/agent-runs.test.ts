// AgentX Gateway — POST /api/v1/agent/runs x402 门槛单测。
// B-end (partner) 租户豁免端用户 x402 按次收费（平台统一付费给 AgentX）；
// user 租户在 x402 启用时仍被拦截返回 402 Payment required。
import { describe, it, expect, beforeEach, vi } from 'vitest'
import express, { type NextFunction, type Request, type Response } from 'express'
import request from 'supertest'

const proxyMock = vi.hoisted(() => ({
  streamRun: vi.fn(async () => ({
    ok: true,
    status: 200,
    body: new Response(
      new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(new TextEncoder().encode('data: {"type":"done","usage":{"totalTokens":10},"llmSource":"byok"}\n\n'))
          c.close()
        },
      }),
      { status: 200 },
    ),
  })),
}))

const x402Mock = vi.hoisted(() => ({
  x402Available: vi.fn(() => true),
  x402Guard: (_req: Request, res: Response, _next: NextFunction) =>
    res.status(402).json({ error: 'Payment required' }),
}))

vi.mock('../src/services/x402', () => x402Mock)
vi.mock('../src/services/conversation-proxy', () => ({ getConversationProxy: () => proxyMock }))
vi.mock('../src/services/agent-access', () => ({
  canAccessAgent: vi.fn(async () => true),
  filterAccessibleAgents: vi.fn(async (candidates: unknown[]) => candidates),
  resolveAccessSubject: (wallet: string, kind?: string, endUserId?: string) =>
    kind === 'partner' && endUserId && /^0x[0-9a-fA-F]{40}$/.test(endUserId)
      ? endUserId.toLowerCase()
      : wallet || 'unknown',
}))
vi.mock('../src/lib/db', () => ({ getPool: () => ({ query: vi.fn(async () => ({ rows: [] })) }) }))
vi.mock('../src/lib/crypto', () => ({ decryptApiKey: (enc: string) => (enc ? 'decrypted-key' : '') }))
vi.mock('../src/middleware/rate-limiter', () => ({ updateQuota: vi.fn(async () => {}) }))
vi.mock('../src/services/usage', () => ({ recordUsage: vi.fn(async () => {}) }))

import agentRunsRouter from '../src/routes/agent-runs'

interface TenantCtx {
  id: string
  walletAddress: string
  kind?: string
}
let currentTenant: TenantCtx | undefined

const app = express()
app.use(express.json())
app.use((req: Request, _res: Response, next: NextFunction) => {
  ;(req as Request & { tenant?: TenantCtx }).tenant = currentTenant
  next()
})
app.use('/api/v1/agent', agentRunsRouter)

beforeEach(() => {
  currentTenant = { id: 't1', walletAddress: '0xTenant', kind: 'user' }
  proxyMock.streamRun.mockClear()
  x402Mock.x402Available.mockClear()
  x402Mock.x402Available.mockReturnValue(true)
})

describe('POST /api/v1/agent/runs — x402 gating by tenant kind', () => {
  it('402 when x402 is enabled and the caller is a regular user tenant', async () => {
    const res = await request(app)
      .post('/api/v1/agent/runs')
      .set('X-End-User-Id', '1')
      .send({ message: 'hi' })
    expect(res.status).toBe(402)
    expect(res.body).toEqual({ error: 'Payment required' })
    expect(proxyMock.streamRun).not.toHaveBeenCalled()
  })

  it('bypasses x402 for partner (B-end) tenants — platform pays centrally', async () => {
    currentTenant = { id: 't1', walletAddress: '0xTenant', kind: 'partner' }
    const res = await request(app)
      .post('/api/v1/agent/runs')
      .set('X-End-User-Id', '1')
      .send({ message: 'hi', prompt: 'inline prompt' })
    expect(res.status).toBe(200)
    expect(proxyMock.streamRun).toHaveBeenCalled()
  })

  it('bypasses x402 entirely when x402 is disabled', async () => {
    x402Mock.x402Available.mockReturnValue(false)
    const res = await request(app)
      .post('/api/v1/agent/runs')
      .set('X-End-User-Id', '1')
      .send({ message: 'hi', prompt: 'inline prompt' })
    expect(res.status).toBe(200)
    expect(proxyMock.streamRun).toHaveBeenCalled()
  })
})
