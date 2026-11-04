// Actora Gateway — MCP conversation & task tools unit tests.
// Covers the R-extension of the MCP surface (P8/P9):
//   actora_gateway_chat / create_session / create_task / get_task / list_tasks / cancel_task
// Each tool requires `api_key` (X-Api-Key) or `access_token` (JWT) and proxies to
// the local gateway REST endpoints. Outbound fetch is mocked.
import { describe, it, expect, vi } from 'vitest'
import express from 'express'
import request from 'supertest'
import mcpRouter from '../src/routes/mcp'

// R14 isolation-scope contract: only the 6 actora_gateway_* conversation/task
// tools require a registered-user JWT. Non-conversation tools (on-chain reads,
// identity, subscription, …) must stay usable without one (B-end path). Mock
// only the on-chain read used below; keep the rest of the module real.
vi.mock('../src/services/chain-data-reader', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../src/services/chain-data-reader')>()
  return {
    ...mod,
    chainDataReader: {
      ...mod.chainDataReader,
      totalAgents: vi.fn(async () => 2),
    },
  }
})

const app = express()
app.use(express.json())
app.use('/mcp', mcpRouter)

const callTool = async (name: string, args: Record<string, unknown>) => {
  const res = await request(app).post('/mcp').send({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name, arguments: args },
  })
  return res.body
}

const callToolWithHeaders = async (name: string, args: Record<string, unknown>, headers: Record<string, string>) => {
  const res = await request(app).post('/mcp').set(headers).send({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name, arguments: args },
  })
  return res.body
}

const textOf = (body: any): string => body?.result?.content?.[0]?.text ?? ''

// ── tools/list ────────────────────────────────────────────────────────────

describe('MCP tools/list — marketplace & tenant tools', () => {
  it('registers the 9 marketplace / tenant tools (52 total)', async () => {
    const res = await request(app).post('/mcp').send({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} })
    const names: string[] = res.body.result.tools.map((t: any) => t.name)
    expect(names).toHaveLength(52)
    for (const n of [
      'actora_listing_get',
      'actora_listing_set',
      'actora_listing_price',
      'actora_listing_delist',
      'actora_endpoint_probe',
      'actora_endpoint_status',
      'actora_payload_key_list',
      'actora_tenant_plans',
      'actora_tenant_usage',
    ]) {
      expect(names).toContain(n)
    }
  })
})

describe('marketplace listing tools', () => {
  it('actora_listing_get proxies a public GET (central agent, negative id)', async () => {
    const fetchMock = vi.fn(async (url: any) => {
      expect(String(url)).toContain('/api/v1/agent-listings/central/-2')
      return new Response(JSON.stringify({ listing: { visibility: 'public' } }), { status: 200 })
    })
    vi.stubGlobal('fetch', fetchMock)
    const body = await callTool('actora_listing_get', { chain: 'central', agentId: -2 })
    expect(JSON.parse(textOf(body)).listing.visibility).toBe('public')
  })

  it('actora_listing_set requires access_token', async () => {
    const body = await callTool('actora_listing_set', { chain: 'bsc', agentId: 1 })
    expect(JSON.parse(textOf(body)).error).toContain('access_token')
  })

  it('actora_listing_set PUTs with Bearer and pricing fields', async () => {
    const fetchMock = vi.fn(async (url: any, init: any) => {
      expect(String(url)).toContain('/api/v1/agent-listings/bsc/1')
      expect(init.method).toBe('PUT')
      expect(init.headers.Authorization).toBe('Bearer jwt')
      expect(JSON.parse(init.body)).toMatchObject({ pricingType: 'per_call', priceUsdCents: 5 })
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    })
    vi.stubGlobal('fetch', fetchMock)
    const body = await callTool('actora_listing_set', {
      chain: 'bsc', agentId: 1, pricingType: 'per_call', priceUsdCents: 5, access_token: 'jwt',
    })
    expect(JSON.parse(textOf(body)).ok).toBe(true)
  })

  it('actora_tenant_usage forwards days and Bearer', async () => {
    const fetchMock = vi.fn(async (url: any, init: any) => {
      expect(String(url)).toContain('/api/v1/tenant/usage?days=7')
      expect(init.headers.Authorization).toBe('Bearer jwt')
      return new Response(JSON.stringify({ summary: [] }), { status: 200 })
    })
    vi.stubGlobal('fetch', fetchMock)
    const body = await callTool('actora_tenant_usage', { days: 7, access_token: 'jwt' })
    expect(JSON.parse(textOf(body)).summary).toEqual([])
  })

  it('actora_endpoint_status requires access_token', async () => {
    const body = await callTool('actora_endpoint_status', {})
    expect(JSON.parse(textOf(body)).error).toContain('access_token')
  })

  it('actora_endpoint_status GETs /api/v1/tenant/endpoints with Bearer', async () => {
    const fetchMock = vi.fn(async (url: any, init: any) => {
      expect(String(url)).toContain('/api/v1/tenant/endpoints')
      expect(init.headers.Authorization).toBe('Bearer jwt')
      return new Response(
        JSON.stringify({ summary: { total: 1, live: 1 }, endpoints: [{ chain: 'central', agent_id: -2 }] }),
        { status: 200 },
      )
    })
    vi.stubGlobal('fetch', fetchMock)
    const body = await callTool('actora_endpoint_status', { access_token: 'jwt' })
    expect(JSON.parse(textOf(body)).summary.live).toBe(1)
  })
})

describe('MCP scopes — /mcp/platform and /mcp/tenant', () => {
  const listAt = async (path: string) => {
    const res = await request(app).post(path).send({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} })
    return (res.body.result.tools as any[]).map(t => t.name)
  }

  it('platform scope exposes developer tools only', async () => {
    const names = await listAt('/mcp/platform')
    expect(names).toHaveLength(43)
    expect(names).toContain('actora_identity_list')
    expect(names).toContain('actora_listing_set')
    expect(names).not.toContain('actora_gateway_chat')
  })

  it('tenant scope exposes B-side tools only', async () => {
    const names = await listAt('/mcp/tenant')
    expect(names).toHaveLength(9)
    expect(names).toContain('actora_gateway_chat')
    expect(names).toContain('actora_tenant_usage')
    expect(names).not.toContain('actora_identity_list')
  })

  it('platform scope rejects B-side tool calls', async () => {
    const res = await request(app).post('/mcp/platform').send({
      jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'actora_gateway_chat', arguments: { message: 'hi' } },
    })
    expect(res.body.error.code).toBe(-32601)
  })

  it('keeps /mcp as the aggregate surface (52)', async () => {
    const names = await listAt('/mcp')
    expect(names).toHaveLength(52)
  })
})

describe('MCP tools/list — conversation & task tools', () => {
  it('registers all 6 gateway conversation/task tools', async () => {
    const res = await request(app).post('/mcp').send({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} })
    const names: string[] = res.body.result.tools.map((t: any) => t.name)
    for (const n of [
      'actora_gateway_chat',
      'actora_gateway_create_session',
      'actora_gateway_create_task',
      'actora_gateway_get_task',
      'actora_gateway_list_tasks',
      'actora_gateway_cancel_task',
    ]) {
      expect(names).toContain(n)
    }
  })
})

// ── actora_gateway_chat ───────────────────────────────────────────────────

describe('actora_gateway_chat', () => {
  it('rejects missing message', async () => {
    const body = await callTool('actora_gateway_chat', { message: undefined as any })
    expect(JSON.parse(textOf(body)).error).toBe('message is required')
  })

  it('rejects missing auth (no access_token)', async () => {
    const body = await callTool('actora_gateway_chat', { message: 'hi' })
    expect(JSON.parse(textOf(body)).error).toContain('access_token (registered-user JWT) is required')
  })

  it('rejects B-end api_key auth — MCP is registered-user only', async () => {
    const body = await callTool('actora_gateway_chat', { message: 'hi', api_key: 'actora_abcd1234' })
    expect(JSON.parse(textOf(body)).error).toContain('access_token (registered-user JWT) is required')
  })

  it('collects SSE events into a reply using Bearer JWT auth', async () => {
    const fetchMock = vi.fn(async (url: any, init: any) => {
      expect(String(url)).toContain('/api/v1/agent/runs')
      expect(init.headers.Authorization).toBe('Bearer jwt')
      expect(init.headers['X-Api-Key']).toBeUndefined()
      const sse = [
        `data: ${JSON.stringify({ type: 'text', content: 'Hel' })}`,
        '',
        `data: ${JSON.stringify({ type: 'text', content: 'lo' })}`,
        '',
        `data: ${JSON.stringify({ type: 'tool_call', toolName: 't', toolArgs: { a: 1 } })}`,
        '',
        `data: ${JSON.stringify({ type: 'done' })}`,
        '',
      ].join('\n')
      return new Response(sse, { status: 200 })
    })
    vi.stubGlobal('fetch', fetchMock)
    const body = await callTool('actora_gateway_chat', { message: 'hi', agent_id: 1, access_token: 'jwt' })
    const result = JSON.parse(textOf(body))
    expect(result.reply).toBe('Hello')
    expect(result.tool_calls).toEqual([{ name: 't', arguments: { a: 1 } }])
  })

  it('surfaces an SSE error event as {error}', async () => {
    const fetchMock = vi.fn(async () => {
      const sse = `data: ${JSON.stringify({ type: 'error', error: 'boom' })}\n\n`
      return new Response(sse, { status: 200 })
    })
    vi.stubGlobal('fetch', fetchMock)
    const body = await callTool('actora_gateway_chat', { message: 'hi', access_token: 'jwt' })
    expect(JSON.parse(textOf(body)).error).toBe('boom')
  })

  it('accepts Authorization: Bearer as access_token for MCP directory clients', async () => {
    const fetchMock = vi.fn(async (url: any, init: any) => {
      expect(String(url)).toContain('/api/v1/agent/runs')
      expect(init.headers.Authorization).toBe('Bearer header-jwt')
      return new Response(
        `data: ${JSON.stringify({ type: 'text', content: 'ok' })}\n\ndata: ${JSON.stringify({ type: 'done' })}\n\n`,
        { status: 200 },
      )
    })
    vi.stubGlobal('fetch', fetchMock)
    const body = await callToolWithHeaders(
      'actora_gateway_chat',
      { message: 'hi', agent_id: 1 },
      { Authorization: 'Bearer header-jwt' },
    )
    expect(JSON.parse(textOf(body)).reply).toBe('ok')
  })
})

// ── actora_gateway_create_task ────────────────────────────────────────────

describe('actora_gateway_create_task', () => {
  it('rejects missing session_id or message', async () => {
    const body = await callTool('actora_gateway_create_task', { api_key: 'actora_test', session_id: 's1' })
    expect(JSON.parse(textOf(body)).error).toContain('session_id and message are required')
  })

  it('forwards task creation with Bearer JWT auth and camelCase body', async () => {
    const fetchMock = vi.fn(async (url: any, init: any) => {
      expect(String(url)).toContain('/api/v1/sessions/s1/tasks')
      expect(init.headers.Authorization).toBe('Bearer jwt')
      expect(init.method).toBe('POST')
      expect(init.body).toContain('"agentId":7')
      expect(init.body).toContain('"message":"do it"')
      return new Response(JSON.stringify({ id: 't1', status: 'queued' }), { status: 201 })
    })
    vi.stubGlobal('fetch', fetchMock)
    const body = await callTool('actora_gateway_create_task', {
      session_id: 's1',
      message: 'do it',
      agent_id: 7,
      access_token: 'jwt',
    })
    const result = JSON.parse(textOf(body))
    expect(result.id).toBe('t1')
    expect(result.status).toBe('queued')
  })
})

// ── actora_gateway_create_session / get_task / list_tasks / cancel_task ───

describe('actora_gateway session & task management tools', () => {
  it('create_session POSTs to /sessions with agent_id', async () => {
    const fetchMock = vi.fn(async (url: any, init: any) => {
      expect(String(url)).toContain('/api/v1/sessions')
      expect(init.body).toContain('"agentId":3')
      return new Response(JSON.stringify({ id: 'sx', tenant: 'partner-x' }), { status: 201 })
    })
    vi.stubGlobal('fetch', fetchMock)
    const body = await callTool('actora_gateway_create_session', { agent_id: 3, access_token: 'jwt' })
    const result = JSON.parse(textOf(body))
    expect(result.id).toBe('sx')
  })

  it('get_task GETs /tasks/:id', async () => {
    const fetchMock = vi.fn(async (url: any) => {
      expect(String(url)).toContain('/api/v1/tasks/t9')
      return new Response(JSON.stringify({ id: 't9', status: 'done' }), { status: 200 })
    })
    vi.stubGlobal('fetch', fetchMock)
    const body = await callTool('actora_gateway_get_task', { task_id: 't9', access_token: 'jwt' })
    expect(JSON.parse(textOf(body)).status).toBe('done')
  })

  it('list_tasks GETs /sessions/:id/tasks', async () => {
    const fetchMock = vi.fn(async (url: any) => {
      expect(String(url)).toContain('/api/v1/sessions/s1/tasks')
      return new Response(JSON.stringify({ tasks: [{ id: 't1', status: 'running' }] }), { status: 200 })
    })
    vi.stubGlobal('fetch', fetchMock)
    const body = await callTool('actora_gateway_list_tasks', { session_id: 's1', access_token: 'jwt' })
    expect(JSON.parse(textOf(body)).tasks).toHaveLength(1)
  })

  it('cancel_task DELETEs /tasks/:id', async () => {
    const fetchMock = vi.fn(async (_url: any, init: any) => {
      expect(init.method).toBe('DELETE')
      return new Response(JSON.stringify({ id: 't9', status: 'cancelled' }), { status: 200 })
    })
    vi.stubGlobal('fetch', fetchMock)
    const body = await callTool('actora_gateway_cancel_task', { task_id: 't9', access_token: 'jwt' })
    expect(JSON.parse(textOf(body)).status).toBe('cancelled')
  })
})

// ── 非对话 MCP 工具 —— R14 隔离范围契约 ──────────────────────────────────
// R14 的「仅注册用户 JWT」只作用于 6 个 actora_gateway_* 对话/任务工具；
// 其余 32 个非对话工具（链上读/写、identity、subscription 等）不带 access_token
// 也应可用——这正是 B 端替代路径 3 的契约（B 端 key 直接走 MCP 读链上数据）。

describe('non-conversation MCP tools — no JWT required (R14 isolation scope)', () => {
  it('actora_identity_total_count succeeds without access_token', async () => {
    const body = await callTool('actora_identity_total_count', { chain: 'bsc' })
    expect(JSON.parse(textOf(body)).totalAgents).toBe(2)
    expect(JSON.parse(textOf(body)).chain).toBe('BSC')
  })
})

// ── 链域：bsc / ethereum / base（sepolia 已下线）─────────────────────────────

describe('MCP chain domain', () => {
  it('tools/list 的 chain enum 只含 bsc / ethereum / base', async () => {
    const res = await request(app).post('/mcp').send({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} })
    const tool = res.body.result.tools.find((t: any) => t.name === 'actora_identity_total_count')
    expect(tool.inputSchema.properties.chain.enum).toEqual(['bsc', 'ethereum', 'base'])
    expect(tool.inputSchema.properties.chain.description).toContain('bsc')
  })

  it('省略 chain → 默认 bsc', async () => {
    const body = await callTool('actora_identity_total_count', {})
    expect(JSON.parse(textOf(body)).chain).toBe('BSC')
  })

  it('ethereum / base 各自返回对应链名', async () => {
    const cases: [string, string][] = [['ethereum', 'Ethereum'], ['base', 'Base']]
    for (const [chain, label] of cases) {
      const body = await callTool('actora_identity_total_count', { chain })
      expect(JSON.parse(textOf(body)).chain).toBe(label)
    }
  })

  it('sepolia 已下线 → 显式拒绝，不静默换链', async () => {
    const body = await callTool('actora_identity_total_count', { chain: 'sepolia' })
    const out = JSON.parse(textOf(body))
    expect(out.error).toContain('unsupported chain')
    expect(out.error).toContain('bsc | ethereum | base')
  })
})

// ── actora_gateway_tenant：access_token 与历史 accessToken 双入口 ──────────
// 目录型 MCP 客户端只能配 Authorization 头，所以 Bearer 必须能覆盖这个工具。

describe('actora_gateway_tenant', () => {
  it('缺少 token → access_token required', async () => {
    const body = await callTool('actora_gateway_tenant', {})
    expect(JSON.parse(textOf(body)).error).toContain('access_token required')
  })

  it('Authorization: Bearer 注入 access_token 后调用 /tenant/me', async () => {
    const fetchMock = vi.fn(async (url: any, init: any) => {
      expect(String(url)).toContain('/api/v1/tenant/me')
      expect(init.headers.Authorization).toBe('Bearer header-jwt')
      return new Response(JSON.stringify({ id: 't1', plan: { name: 'Pro' } }), { status: 200 })
    })
    vi.stubGlobal('fetch', fetchMock)
    const body = await callToolWithHeaders('actora_gateway_tenant', {}, { Authorization: 'Bearer header-jwt' })
    expect(JSON.parse(textOf(body)).plan.name).toBe('Pro')
  })

  it('历史参数名 accessToken 仍兼容', async () => {
    const fetchMock = vi.fn(async (_url: any, init: any) => {
      expect(init.headers.Authorization).toBe('Bearer legacy-jwt')
      return new Response(JSON.stringify({ id: 't1', plan: { name: 'Free' } }), { status: 200 })
    })
    vi.stubGlobal('fetch', fetchMock)
    const body = await callTool('actora_gateway_tenant', { accessToken: 'legacy-jwt' })
    expect(JSON.parse(textOf(body)).plan.name).toBe('Free')
  })
})
