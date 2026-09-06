// Actora Gateway — Agent Payer 组合鉴权（agentPayerAuth）与租户归属门卫单测。
// 覆盖：
//   1) 中间件：无凭证 401 / 平台 ADMIN_KEY → scope 'admin' / 租户 API Key → scope 'tenant'
//   2) 路由：tenant 只能操作自有 agent（403 越权），admin 全量
//   3) list 在 tenant 下按归属过滤（SQL 追加 JOIN）
import { describe, it, expect, vi, beforeEach } from 'vitest'
import crypto from 'crypto'
import request from 'supertest'
import express from 'express'

const queryMock = vi.hoisted(() => vi.fn())
vi.mock('../src/lib/db', () => ({
  getPool: () => ({ query: queryMock }),
}))
vi.mock('../src/middleware/rate-limiter', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../src/middleware/rate-limiter')>()
  return { ...mod, getRedis: vi.fn(() => null) }
})
vi.mock('../src/config', () => ({
  config: { jwtSecret: 'test-secret', sessionTtlSec: 3600 },
}))
vi.mock('../src/services/agent-payer', () => ({
  bindAgentPayerWallet: vi.fn(async () => {}),
  resolveAgentPayer: vi.fn(async (agentId: number) => ({
    agentId,
    email: 'a@x.com',
    walletAddress: '0xWalletA',
    chain: 'oxachain',
    sessionUnlocked: false,
  })),
  unlockAgentPayerSession: vi.fn(async () => ({ address: '0xWalletA', expiresAt: '2026-09-01T00:00:00.000Z' })),
  agentPayerChainBalance: vi.fn(async () => '1000000000000000000'),
}))

import { agentPayerAuth } from '../src/middleware/agentPayerAuth'
import { adminAuth as adminAuthMw } from '../src/middleware/adminAuth'
import agentPayersRouter from '../src/routes/agent-payers'

const hash = (k: string) => crypto.createHash('sha256').update(k).digest('hex')

// agents 归属：agentId 1 → 0xOwnerA；agentId 2 → 0xOwnerB
const OWNERSHIP: Record<number, string> = { 1: '0xOwnerA', 2: '0xOwnerB' }
const TENANT_A = 'actora_tenantA'

function tenantRow(id: string, wallet: string) {
  return {
    id,
    wallet_address: wallet,
    status: 'active',
    api_key: null,
    api_key_hash: null,
    quota_daily: 0,
    quota_used: 0,
    rate_limit_rpm: 5,
    max_concurrent: 1,
    kind: 'partner',
    allow_parallel_tasks: null,
    plan_id: null,
    plan_slug: 'free',
    plan_features: null,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  queryMock.mockImplementation(async (sql: string, params: unknown[]) => {
    if (sql.includes('t.api_key_hash')) {
      return { rows: params[0] === hash(TENANT_A) ? [tenantRow('t-a', '0xOwnerA')] : [] }
    }
    if (sql.includes('FROM agents')) {
      const [agentId, owner] = params as [number, string]
      const owned = OWNERSHIP[Number(agentId)]?.toLowerCase() === String(owner).toLowerCase()
      return { rows: owned ? [{ exists: 1 }] : [] }
    }
    if (sql.includes('FROM agent_payer_wallets ap')) {
      const now = new Date().toISOString()
      return {
        rows: [
          { agent_id: 1, email: 'a@x.com', wallet_address: '0xWalletA', chain: 'oxachain', session_unlocked: false, session_expires_at: null, created_at: now, updated_at: now },
        ],
      }
    }
    if (sql.includes('DELETE FROM agent_payer_wallets')) {
      return { rows: [{ agent_id: params[0] }] }
    }
    return { rows: [] }
  })
})

function mockReq(headers: Record<string, string>): any {
  return { headers, tenant: undefined, agentPayerAuth: undefined }
}
function mockRes(): any {
  const res: any = { statusCode: 0, body: null }
  res.status = (c: number) => { res.statusCode = c; return res }
  res.json = (b: any) => { res.body = b; return res }
  return res
}
function runMiddleware(req: any, res: any): Promise<boolean> {
  return new Promise((resolve) => {
    agentPayerAuth(req, res, () => resolve(true))
    // 中间件若直接应答则不会调用 next —— 以是否写状态码判断
    setImmediate(() => resolve(res.statusCode !== 0))
  })
}

// ── 中间件鉴权 ──────────────────────────────────────────────────────────

describe('agentPayerAuth middleware', () => {
  it('无凭证 → 401', async () => {
    process.env.ADMIN_KEY = 'sk-admin'
    const res = mockRes()
    await runMiddleware(mockReq({}), res)
    expect(res.statusCode).toBe(401)
  })

  it('X-Admin-Key 匹配平台 ADMIN_KEY → scope=admin', async () => {
    process.env.ADMIN_KEY = 'sk-admin'
    const req = mockReq({ 'x-admin-key': 'sk-admin' })
    const res = mockRes()
    await runMiddleware(req, res)
    expect(res.statusCode).toBe(0)
    expect(req.agentPayerAuth).toEqual({ scope: 'admin' })
  })

  it('Authorization: Bearer <ADMIN_KEY> → scope=admin', async () => {
    process.env.ADMIN_KEY = 'sk-admin'
    const req = mockReq({ authorization: 'Bearer sk-admin' })
    const res = mockRes()
    await runMiddleware(req, res)
    expect(res.statusCode).toBe(0)
    expect(req.agentPayerAuth).toEqual({ scope: 'admin' })
  })

  it('合法租户 API Key → scope=tenant 且 req.tenant 解析', async () => {
    const req = mockReq({ 'x-api-key': TENANT_A })
    const res = mockRes()
    await runMiddleware(req, res)
    expect(res.statusCode).toBe(0)
    expect(req.agentPayerAuth).toEqual({ scope: 'tenant' })
    expect(req.tenant?.id).toBe('t-a')
    expect(req.tenant?.walletAddress).toBe('0xOwnerA')
  })

  it('非法 API Key → 401', async () => {
    const req = mockReq({ 'x-api-key': 'actora_bogus' })
    const res = mockRes()
    await runMiddleware(req, res)
    expect(res.statusCode).toBe(401)
  })

  it('主密钥与租户 Key 同时提供 → 优先 admin', async () => {
    process.env.ADMIN_KEY = 'sk-admin'
    const req = mockReq({ 'x-admin-key': 'sk-admin', 'x-api-key': TENANT_A })
    const res = mockRes()
    await runMiddleware(req, res)
    expect(req.agentPayerAuth).toEqual({ scope: 'admin' })
  })
})

// ── 路由租户归属门卫 ────────────────────────────────────────────────────

describe('agent-payers routes (tenant scope)', () => {
  const app = express()
  app.use(express.json())
  app.use('/api/v1/admin/agent-payers', agentPayersRouter)

  it('tenant 绑定自有 agent（#1）→ 201', async () => {
    const res = await request(app)
      .post('/api/v1/admin/agent-payers')
      .set('X-Api-Key', TENANT_A)
      .send({ agentId: 1, email: 'a@x.com', walletAddress: '0xWalletA' })
    expect(res.status).toBe(201)
    expect(res.body.success).toBe(true)
  })

  it('tenant 绑定他人 agent（#2）→ 403', async () => {
    const res = await request(app)
      .post('/api/v1/admin/agent-payers')
      .set('X-Api-Key', TENANT_A)
      .send({ agentId: 2, email: 'a@x.com', walletAddress: '0xWalletB' })
    expect(res.status).toBe(403)
    expect(res.body.error).toContain('does not own')
  })

  it('admin 绑定任意 agent → 201', async () => {
    process.env.ADMIN_KEY = 'sk-admin'
    const res = await request(app)
      .post('/api/v1/admin/agent-payers')
      .set('X-Admin-Key', 'sk-admin')
      .send({ agentId: 2, email: 'b@x.com', walletAddress: '0xWalletB' })
    expect(res.status).toBe(201)
  })

  it('tenant list → 仅自有 agent（SQL 含归属 JOIN）', async () => {
    const res = await request(app).get('/api/v1/admin/agent-payers').set('X-Api-Key', TENANT_A)
    expect(res.status).toBe(200)
    expect(res.body.wallets).toHaveLength(1)
    const sql = queryMock.mock.calls.find((c) => String(c[0]).includes('FROM agent_payer_wallets ap'))?.[0]
    expect(String(sql)).toContain('JOIN agents a ON a.id = ap.agent_id')
  })

  it('tenant 查询他人 agent 详情 → 403；自有 agent → 200', async () => {
    const res1 = await request(app).get('/api/v1/admin/agent-payers/2').set('X-Api-Key', TENANT_A)
    expect(res1.status).toBe(403)
    const res2 = await request(app).get('/api/v1/admin/agent-payers/1').set('X-Api-Key', TENANT_A)
    expect(res2.status).toBe(200)
  })

  it('tenant 解锁他人 agent → 403；自有 agent → 200', async () => {
    const res1 = await request(app).post('/api/v1/admin/agent-payers/2/unlock').set('X-Api-Key', TENANT_A).send({ code: '123456' })
    expect(res1.status).toBe(403)
    const res2 = await request(app).post('/api/v1/admin/agent-payers/1/unlock').set('X-Api-Key', TENANT_A).send({ code: '123456' })
    expect(res2.status).toBe(200)
    expect(res2.body.success).toBe(true)
  })

  it('tenant 删除他人 agent → 403；自有 agent → 200', async () => {
    const res1 = await request(app).delete('/api/v1/admin/agent-payers/2').set('X-Api-Key', TENANT_A)
    expect(res1.status).toBe(403)
    const res2 = await request(app).delete('/api/v1/admin/agent-payers/1').set('X-Api-Key', TENANT_A)
    expect(res2.status).toBe(200)
  })

  it('无凭证 → 401', async () => {
    const res = await request(app).get('/api/v1/admin/agent-payers')
    expect(res.status).toBe(401)
  })
})

// ── 挂载顺序回归（index.ts 同款布局）─────────────────────────────────────
// agent-payers 必须挂载在 adminRouter（根级 router.use(adminAuth)）之前，
// 否则会被 adminAuth 抢先 401，租户 API Key 永远进不来。

describe('agent-payers mount order vs adminRouter', () => {
  const app2 = express()
  const adminStub = express.Router()
  adminStub.use(adminAuthMw)
  adminStub.get('/system', (_req, res) => res.json({ ok: true }))
  app2.use(express.json())
  app2.use('/api/v1/admin/agent-payers', agentPayersRouter)
  app2.use('/api/v1/admin', adminStub)

  it('agent-payers 无凭证 → agentPayerAuth 的 401 文案（未被 adminAuth 拦截）', async () => {
    process.env.ADMIN_KEY = 'sk-admin'
    const res = await request(app2).get('/api/v1/admin/agent-payers')
    expect(res.status).toBe(401)
    expect(res.body.error).toBe('Unauthorized: admin key or tenant API key required')
  })

  it('agent-payers 合法租户 Key → 200（透传成功）', async () => {
    const res = await request(app2).get('/api/v1/admin/agent-payers').set('X-Api-Key', TENANT_A)
    expect(res.status).toBe(200)
    expect(res.body.wallets).toHaveLength(1)
  })

  it('其他 admin 路径仍由 adminAuth 保护', async () => {
    const res = await request(app2).get('/api/v1/admin/system')
    expect(res.status).toBe(401)
    expect(res.body.error).toBe('Unauthorized: invalid admin key')
  })
})
