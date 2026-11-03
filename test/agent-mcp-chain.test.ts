// ---------------------------------------------------------------------------
// Actora Gateway — Agent 级 MCP 的链参数域（082 后续）
// ---------------------------------------------------------------------------
// /mcp/agent/:agentId 支持 ?chain=bsc|ethereum|base（默认 bsc）；sepolia 已下线。
// 非法链必须在读链之前显式 400，禁止静默换成默认链取数据。
// ---------------------------------------------------------------------------
import { describe, it, expect } from 'vitest'
import express from 'express'
import request from 'supertest'
import agentMcpRouter, { assertSafeSkillEndpoint } from '../src/routes/agent-mcp'

const app = express()
app.use(express.json())
app.use('/mcp/agent', agentMcpRouter)

const post = (url: string, body: Record<string, unknown>) => request(app).post(url).send(body)

const callBody = (args: Record<string, unknown> = {}) => ({
  jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'any_tool', arguments: args },
})

describe('POST /mcp/agent/:agentId — 执行门控', () => {
  it('tools/call 无 JWT → -32001 并提示鉴权', async () => {
    const res = await post('/mcp/agent/7', callBody())

    expect(res.body.error.code).toBe(-32001)
    expect(res.body.error.message).toContain('Authentication required')
  })

  it('无效 JWT 同样拒绝，不会去读链上 Agent', async () => {
    const res = await request(app)
      .post('/mcp/agent/7')
      .set('Authorization', 'Bearer not-a-jwt')
      .send(callBody())

    expect(res.body.error.code).toBe(-32001)
    expect(res.body.error.message).toContain('Authentication required')
  })
})

describe('assertSafeSkillEndpoint — SSRF 防护', () => {
  it.each([
    'http://localhost:3000/mcp',
    'http://127.0.0.1:8080',
    'http://10.0.0.5',
    'http://172.20.1.1',
    'http://REDACTED_HOST',
    'http://169.254.169.254/latest/meta-data',
    'http://metadata.internal',
    'file:///etc/passwd',
  ])('拒绝 %s', (endpoint) => {
    expect(() => assertSafeSkillEndpoint(endpoint)).toThrow()
  })

  it('放行公网 http(s) 端点', () => {
    expect(assertSafeSkillEndpoint('https://api.example.com/mcp').hostname).toBe('api.example.com')
    expect(assertSafeSkillEndpoint('http://8.8.8.8/tool').hostname).toBe('8.8.8.8')
  })
})

describe('POST /mcp/agent/:agentId — 链参数', () => {
  it('sepolia 已下线 → 400 且提示可用链', async () => {
    const res = await post('/mcp/agent/7?chain=sepolia', { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} })

    expect(res.status).toBe(400)
    expect(res.body.error.message).toContain('Unsupported chain "sepolia"')
    expect(res.body.error.message).toContain('bsc | ethereum | base')
  })

  it('未注册链（solana）→ 400', async () => {
    const res = await post('/mcp/agent/7?chain=solana', { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} })

    expect(res.status).toBe(400)
    expect(res.body.error.message).toContain('bsc | ethereum | base')
  })

  it('非法 agentId → 400', async () => {
    const res = await post('/mcp/agent/abc', { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} })

    expect(res.status).toBe(400)
    expect(res.body.error.message).toBe('Invalid agent ID')
  })
})
