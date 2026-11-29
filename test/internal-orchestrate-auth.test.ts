// ---------------------------------------------------------------------------
// Actora Gateway — 内部编排端点信任头门禁
// ---------------------------------------------------------------------------
// Conversation → Gateway 统一走 X-Orchestrate-Token（ORCHESTRATE_TOKEN）。
// 缺少 / 错误 token 必须 401；匹配时才进入业务处理。
// ---------------------------------------------------------------------------
import { describe, expect, it, vi } from 'vitest'
import express from 'express'
import request from 'supertest'

vi.mock('../src/config', () => ({ config: { orchestrateToken: 'test-orch-token' } }))
vi.mock('../src/lib/db', () => ({
  getPool: () => ({ query: async () => ({ rows: [] }) }),
}))
vi.mock('../src/services/agent-access', () => ({
  canAccessAgent: async () => false,
  filterAccessibleAgents: async (_tenant: string, agents: unknown[]) => agents,
}))

import router from '../src/routes/internal-orchestrate'

const app = express()
app.use(express.json())
app.use('/api/v1/internal/orchestrate', router)

describe('X-Orchestrate-Token 门禁', () => {
  it('缺少 token → 401', async () => {
    const res = await request(app).post('/api/v1/internal/orchestrate/list').send({ tenantAddress: '0xabc' })
    expect(res.status).toBe(401)
  })

  it('token 错误 → 401', async () => {
    const res = await request(app)
      .post('/api/v1/internal/orchestrate/list')
      .set('X-Orchestrate-Token', 'wrong')
      .send({ tenantAddress: '0xabc' })
    expect(res.status).toBe(401)
  })

  it('token 正确 → 200', async () => {
    const res = await request(app)
      .post('/api/v1/internal/orchestrate/list')
      .set('X-Orchestrate-Token', 'test-orch-token')
      .send({ tenantAddress: '0xabc' })
    expect(res.status).toBe(200)
    expect(res.body).toEqual({ agents: [] })
  })
})
