// ---------------------------------------------------------------------------
// Actora Gateway — Agent 级 MCP 的链参数域（082 后续）
// ---------------------------------------------------------------------------
// /mcp/agent/:agentId 支持 ?chain=bsc|ethereum|base（默认 bsc）；sepolia 已下线。
// 非法链必须在读链之前显式 400，禁止静默换成默认链取数据。
// ---------------------------------------------------------------------------
import { describe, it, expect } from 'vitest'
import express from 'express'
import request from 'supertest'
import agentMcpRouter from '../src/routes/agent-mcp'

const app = express()
app.use(express.json())
app.use('/mcp/agent', agentMcpRouter)

const post = (url: string, body: Record<string, unknown>) => request(app).post(url).send(body)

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
