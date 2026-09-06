// Actora Gateway — 用户侧 Agent MPC 钱包管理（C-4 /api/v1/billing/agent-wallets）单测。
// 覆盖：
//   1) 未认证 → 401
//   2) 用户只能绑定/解锁/解绑「自有 agent」（agents.owner = tenant.wallet_address），越权 403
//   3) list 仅返回自有 agent 的绑定
import { describe, it, expect, vi, beforeEach } from 'vitest'
import request from 'supertest'
import express from 'express'

const queryMock = vi.hoisted(() => vi.fn())
vi.mock('../src/lib/db', () => ({
  getPool: () => ({ query: queryMock }),
}))
vi.mock('../src/services/agent-payer', () => ({
  bindAgentPayerWallet: vi.fn(async () => {}),
  unlockAgentPayerSession: vi.fn(async () => ({ address: '0xWalletA', expiresAt: '2026-09-10T00:00:00.000Z' })),
}))

import agentWalletsRouter from '../src/routes/agent-wallets'

// agents 归属：agentId 1 → 0xOwnerA（自有）；agentId 2 → 0xOwnerB（他人）
const OWNERSHIP: Record<number, string> = { 1: '0xOwnerA', 2: '0xOwnerB' }

beforeEach(() => {
  vi.clearAllMocks()
  queryMock.mockImplementation(async (sql: string, params: unknown[]) => {
    if (sql.includes('FROM agents')) {
      const [agentId, owner] = params as [number, string]
      const owned = OWNERSHIP[Number(agentId)]?.toLowerCase() === String(owner).toLowerCase()
      return { rows: owned ? [{ exists: 1 }] : [] }
    }
    if (sql.includes('FROM agent_payer_wallets ap')) {
      const now = new Date().toISOString()
      return {
        rows: [
          { agent_id: 1, email: 'a@x.com', wallet_address: '0xWalletA', chain: 'oxachain', session_unlocked: false, session_expires_at: null, created_at: now, updated_at: now, name: 'Agent A', description: 'my agent' },
        ],
      }
    }
    if (sql.includes('DELETE FROM agent_payer_wallets')) {
      return { rows: [{ agent_id: params[0] }] }
    }
    return { rows: [] }
  })
})

/** 以注册用户（access_token 解析出的 req.tenant）身份挂载路由。 */
function buildApp() {
  const app = express()
  app.use(express.json())
  app.use((req: any, _res, next) => {
    const wallet = req.headers['x-test-user'] as string | undefined
    if (wallet) req.tenant = { id: 't-user', walletAddress: wallet, kind: 'user' }
    next()
  })
  app.use('/api/v1/billing/agent-wallets', agentWalletsRouter)
  return app
}

describe('user-side agent-wallets routes', () => {
  const app = buildApp()

  it('未认证 → 401', async () => {
    const res = await request(app).get('/api/v1/billing/agent-wallets')
    expect(res.status).toBe(401)
  })

  it('绑定自有 agent（#1）→ 201', async () => {
    const res = await request(app)
      .post('/api/v1/billing/agent-wallets')
      .set('X-Test-User', '0xOwnerA')
      .send({ agentId: 1, email: 'a@x.com', walletAddress: '0xWalletA' })
    expect(res.status).toBe(201)
    expect(res.body.success).toBe(true)
  })

  it('绑定他人 agent（#2）→ 403', async () => {
    const res = await request(app)
      .post('/api/v1/billing/agent-wallets')
      .set('X-Test-User', '0xOwnerA')
      .send({ agentId: 2, email: 'a@x.com', walletAddress: '0xWalletB' })
    expect(res.status).toBe(403)
    expect(res.body.error).toContain('do not own')
  })

  it('缺失参数 → 400', async () => {
    const res = await request(app)
      .post('/api/v1/billing/agent-wallets')
      .set('X-Test-User', '0xOwnerA')
      .send({ agentId: 1 })
    expect(res.status).toBe(400)
  })

  it('list → 仅返回自有 agent 的绑定', async () => {
    const res = await request(app).get('/api/v1/billing/agent-wallets').set('X-Test-User', '0xOwnerA')
    expect(res.status).toBe(200)
    expect(res.body.wallets).toHaveLength(1)
    expect(res.body.wallets[0].agent_id).toBe(1)
    // SQL 必须按 owner 过滤
    const sql = queryMock.mock.calls.find((c) => String(c[0]).includes('FROM agent_payer_wallets ap'))?.[0]
    expect(String(sql)).toContain('LOWER(a.owner) = LOWER($1)')
  })

  it('解锁自有 agent → 200；他人 agent → 403', async () => {
    const res1 = await request(app)
      .post('/api/v1/billing/agent-wallets/2/unlock')
      .set('X-Test-User', '0xOwnerA')
      .send({ code: '123456' })
    expect(res1.status).toBe(403)
    const res2 = await request(app)
      .post('/api/v1/billing/agent-wallets/1/unlock')
      .set('X-Test-User', '0xOwnerA')
      .send({ code: '123456' })
    expect(res2.status).toBe(200)
    expect(res2.body.success).toBe(true)
    expect(res2.body.expiresAt).toBeTruthy()
  })

  it('解锁缺 code → 400', async () => {
    const res = await request(app)
      .post('/api/v1/billing/agent-wallets/1/unlock')
      .set('X-Test-User', '0xOwnerA')
      .send({})
    expect(res.status).toBe(400)
  })

  it('解绑自有 agent → 200；他人 agent → 403', async () => {
    const res1 = await request(app).delete('/api/v1/billing/agent-wallets/2').set('X-Test-User', '0xOwnerA')
    expect(res1.status).toBe(403)
    const res2 = await request(app).delete('/api/v1/billing/agent-wallets/1').set('X-Test-User', '0xOwnerA')
    expect(res2.status).toBe(200)
  })
})
