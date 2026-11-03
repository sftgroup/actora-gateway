// ---------------------------------------------------------------------------
// Actora Gateway — T4「测试我的 Agent」：/api/v1/agents/:chain/:agentId/mcp-test
// ---------------------------------------------------------------------------
// 网关代 owner 对其 MCP 端点发一次 JSON-RPC 并回放请求 / 响应。
// ---------------------------------------------------------------------------
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import express from 'express'
import request from 'supertest'

const state = vi.hoisted(() => ({
  wallet: '0x1111111111111111111111111111111111111111',
  owner: '0x1111111111111111111111111111111111111111' as string | null,
  centralOwner: '0x1111111111111111111111111111111111111111' as string | null,
  endpoints: [] as { kind: string; url: string; isPrimary: boolean }[],
}))

vi.mock('../src/middleware/auth', () => ({
  authMiddleware: (req: any, _res: any, next: any) => {
    req.tenant = { walletAddress: state.wallet }
    next()
  },
}))

vi.mock('../src/lib/db', () => ({
  getPool: () => ({
    query: async (_sql: string, params: unknown[]) => {
      const wallet = String(params[1] ?? '').toLowerCase()
      return { rows: state.centralOwner && state.centralOwner.toLowerCase() === wallet ? [{ ok: 1 }] : [] }
    },
  }),
}))

vi.mock('../src/services/agent-chain', () => ({
  parseAgentChain: (v: unknown) => (['bsc', 'ethereum', 'base'].includes(String(v)) ? String(v) : null),
  readAgentOwner: async () => state.owner,
}))

vi.mock('../src/services/agent-spec', () => ({
  listAgentEndpoints: async () => state.endpoints,
}))

import agentMcpTestRouter from '../src/routes/agent-mcp-test'

const app = express()
app.use(express.json())
app.use('/api/v1/agents', agentMcpTestRouter)

const OWNER = '0x1111111111111111111111111111111111111111'
const OTHER = '0x2222222222222222222222222222222222222222'

function stubFetch(handler: (url: string, init: RequestInit) => Promise<Response>) {
  const fn = vi.fn(handler)
  vi.stubGlobal('fetch', fn)
  return fn
}

beforeEach(() => {
  state.wallet = OWNER
  state.owner = OWNER
  state.centralOwner = null
  state.endpoints = []
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

describe('POST /api/v1/agents/:chain/:agentId/mcp-test — 门控', () => {
  it('非 owner → 403 且不发起上游请求', async () => {
    state.owner = OTHER
    const fetchMock = stubFetch(async () => new Response('{}', { status: 200 }))

    const res = await request(app)
      .post('/api/v1/agents/bsc/7/mcp-test')
      .send({ method: 'tools/list', endpoint: 'https://agent.example.com/mcp' })

    expect(res.status).toBe(403)
    expect(res.body.error).toBe('NOT_OWNER')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('中心化 agent（负 ID）按 agents.owner 校验', async () => {
    state.centralOwner = OTHER
    const res = await request(app)
      .post('/api/v1/agents/central/-2/mcp-test')
      .send({ method: 'tools/list' })
    expect(res.status).toBe(403)
  })

  it('没有已登记端点且未显式传 endpoint → 400 NO_MCP_ENDPOINT', async () => {
    const res = await request(app).post('/api/v1/agents/bsc/7/mcp-test').send({ method: 'tools/list' })

    expect(res.status).toBe(400)
    expect(res.body.error).toBe('NO_MCP_ENDPOINT')
  })

  it('端点指向私网 / 回环 → 400 INVALID_ENDPOINT', async () => {
    const res = await request(app)
      .post('/api/v1/agents/bsc/7/mcp-test')
      .send({ endpoint: 'http://127.0.0.1:8080/mcp' })

    expect(res.status).toBe(400)
    expect(res.body.error).toBe('INVALID_ENDPOINT')
  })

  it('非法 method → 400', async () => {
    const res = await request(app)
      .post('/api/v1/agents/bsc/7/mcp-test')
      .send({ method: 'resources/list', endpoint: 'https://agent.example.com/mcp' })

    expect(res.status).toBe(400)
    expect(res.body.error).toBe('INVALID_PARAMS')
  })

  it('tools/call 缺 tool → 400', async () => {
    const res = await request(app)
      .post('/api/v1/agents/bsc/7/mcp-test')
      .send({ method: 'tools/call', endpoint: 'https://agent.example.com/mcp' })

    expect(res.status).toBe(400)
    expect(res.body.error).toBe('INVALID_PARAMS')
  })
})

describe('POST /api/v1/agents/:chain/:agentId/mcp-test — 代调用', () => {
  it('未传 endpoint 时用已登记的 MCP 主端点', async () => {
    state.endpoints = [
      { kind: 'a2a', url: 'https://agent.example.com/a2a', isPrimary: true },
      { kind: 'mcp', url: 'https://agent.example.com/mcp', isPrimary: true },
    ]
    const fetchMock = stubFetch(async () => new Response(
      JSON.stringify({ jsonrpc: '2.0', id: 1, result: { tools: [] } }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    ))

    const res = await request(app).post('/api/v1/agents/bsc/7/mcp-test').send({ method: 'tools/list' })

    expect(res.status).toBe(200)
    expect(res.body.endpoint).toBe('https://agent.example.com/mcp')
    expect(fetchMock.mock.calls[0][0]).toBe('https://agent.example.com/mcp')
  })

  it('tools/list 回放请求 / 响应 + 工具列表', async () => {
    stubFetch(async () => new Response(
      JSON.stringify({
        jsonrpc: '2.0', id: 1,
        result: { tools: [{ name: 'get_balance', description: 'Balance', inputSchema: { type: 'object' } }] },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    ))

    const res = await request(app)
      .post('/api/v1/agents/bsc/7/mcp-test')
      .send({ method: 'tools/list', endpoint: 'https://agent.example.com/mcp' })

    expect(res.status).toBe(200)
    expect(res.body.request.method).toBe('tools/list')
    expect(res.body.response.status).toBe(200)
    expect(res.body.tools).toHaveLength(1)
    expect(res.body.tools[0].name).toBe('get_balance')
  })

  it('tools/call 带 tool + arguments 代理到上游并返回文本', async () => {
    const fetchMock = stubFetch(async () => new Response(
      JSON.stringify({
        jsonrpc: '2.0', id: 1,
        result: { content: [{ type: 'text', text: '{"balance":"42"}' }] },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    ))

    const res = await request(app)
      .post('/api/v1/agents/bsc/7/mcp-test')
      .send({
        method: 'tools/call',
        tool: 'get_balance',
        arguments: { address: OWNER },
        endpoint: 'https://agent.example.com/mcp',
      })

    expect(res.status).toBe(200)
    expect(res.body.text).toBe('{"balance":"42"}')
    const sent = JSON.parse(String(fetchMock.mock.calls[0][1]?.body))
    expect(sent.method).toBe('tools/call')
    expect(sent.params).toEqual({ name: 'get_balance', arguments: { address: OWNER } })
  })

  it('上游网络错误 → 502 UPSTREAM_ERROR', async () => {
    stubFetch(async () => { throw new Error('ECONNREFUSED') })

    const res = await request(app)
      .post('/api/v1/agents/bsc/7/mcp-test')
      .send({ method: 'tools/list', endpoint: 'https://agent.example.com/mcp' })

    expect(res.status).toBe(502)
    expect(res.body.error).toBe('UPSTREAM_ERROR')
  })
})
