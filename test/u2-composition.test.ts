// Actora Gateway — U2 组合根路由归属单测（P4-2）
// 覆盖三条分流断言：
//   · /api/v1/agent/*（U2 鉴权块）vs /api/v1/agents/*（U1，在 U2 必须 404）
//   · agent-call 例外入口（匿名 x402，不吃 authMiddleware 的 401）
//   · 非本单元 /api/v1 路径保持 404，不被鉴权中间件改成 401
import { describe, it, expect, vi } from 'vitest'
import request from 'supertest'

// G8 mcp-executor 走进程内 import（决策 B1）；组合根测试只需入参校验，
// mock 掉可避免加载无关的重依赖。
vi.mock('../src/domains/dev-ecosystem/services/mcp-executor', () => ({
  executeToolCall: vi.fn(),
}))

import { createU2App } from '../src/entries/u2-app'

const app = createU2App()

describe('U2 组合根：/api/v1/agent vs /api/v1/agents', () => {
  it('GET /api/v1/agent/runs 落入 U2 鉴权块 → 401；GET /api/v1/agents/1 属 U1 → 404', async () => {
    const agent = await request(app).get('/api/v1/agent/runs')
    expect(agent.status).toBe(401)
    expect(agent.body.error).toMatch(/Authorization/i)

    const agents = await request(app).get('/api/v1/agents/1')
    expect(agents.status).toBe(404)
  })

  it('未声明的 /api/v1 路径保持 404（不被鉴权中间件改成 401）', async () => {
    const res = await request(app).get('/api/v1/tenant/me')
    expect(res.status).toBe(404)
  })
})

describe('U2 组合根：agent-call 例外入口', () => {
  it('POST /api/v1/agents/:id/call 匿名可达（无 Bearer 也非 401），入参校验 400', async () => {
    const badId = await request(app).post('/api/v1/agents/abc/call').send({ message: 'hi' })
    expect(badId.status).toBe(400)
    expect(badId.body.error).toMatch(/positive integer/i)

    const noMessage = await request(app).post('/api/v1/agents/1/call').send({})
    expect(noMessage.status).toBe(400)
    expect(noMessage.body.error).toMatch(/message is required/i)
  })
})
