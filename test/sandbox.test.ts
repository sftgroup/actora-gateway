import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import express from 'express'
import request from 'supertest'

const queryMock = vi.hoisted(() => vi.fn())
const lookupMock = vi.hoisted(() => vi.fn())

/** 模拟 DB 中 sandbox_state 的持久化结果，用于断言写入后的语义而不只是参数形状。 */
let persistedSandboxState: Record<string, unknown> | null = null

function readPersistedSandboxState(): Record<string, unknown> | null {
  return persistedSandboxState
}

vi.mock('../src/lib/db', () => ({ getPool: () => ({ query: queryMock }) }))
vi.mock('node:dns/promises', () => ({ lookup: lookupMock }))

import sandboxRouter from '../src/routes/sandbox'
import { agentOwnerLlmPort } from '../src/services/agent-owner-llm'
import { bindAgentOwnerLlmPort } from '../src/shared/contracts'

const TENANT = { id: 't-1', walletAddress: '0xAbC0000000000000000000000000000000000001' }
const ENDPOINT = 'https://mcp.example.com/mcp'

function makeApp(wallet = TENANT.walletAddress) {
  const app = express()
  app.use(express.json())
  app.use((req, _res, next) => {
    ;(req as any).tenant = { ...TENANT, walletAddress: wallet }
    next()
  })
  app.use('/api/v1/sandbox', sandboxRouter)
  return app
}

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

/** 创建路径：COUNT → used；INSERT → 新行。 */
function mockCreateQueries(used: number) {
  queryMock.mockImplementation(async (sql: string) => {
    if (sql.includes('COUNT(*)::int AS used')) return { rows: [{ used }] }
    if (sql.includes('INSERT INTO agents')) {
      return {
        rows: [{ id: -3, name: 'Demo', description: '', category: 'other', created_at: '2026-11-06T00:00:00Z' }],
      }
    }
    return { rows: [] }
  })
}

/** 探测路径：SELECT → 沙盒行；UPDATE → 合并写入 sandbox_state。 */
function mockProbeQueries(overrides: Record<string, unknown> = {}) {
  persistedSandboxState = {
    endpoint: ENDPOINT,
    protocol: 'mcp',
    ...((overrides.sandbox_state as Record<string, unknown> | undefined) ?? {}),
  }
  queryMock.mockImplementation(async (sql: string, params?: unknown[]) => {
    if (sql.includes('FROM agents') && sql.includes("source = 'sandbox'")) {
      return {
        rows: [
          {
            id: -3,
            owner: '0xabc0000000000000000000000000000000000001',
            name: 'Demo',
            sandbox_state: persistedSandboxState,
            superseded_by: null,
            ...overrides,
          },
        ],
      }
    }
    if (sql.includes('UPDATE agents') && sql.includes('sandbox_state')) {
      const patch = JSON.parse(String(params?.[1] ?? '{}')) as Record<string, unknown>
      persistedSandboxState = { ...(persistedSandboxState ?? {}), ...patch }
      return { rows: [] }
    }
    return { rows: [] }
  })
}

beforeEach(() => {
  queryMock.mockReset()
  lookupMock.mockReset()
  persistedSandboxState = null
  lookupMock.mockResolvedValue([{ address: '93.184.216.34', family: 4 }])
  bindAgentOwnerLlmPort(agentOwnerLlmPort)
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('POST /api/v1/sandbox/agents', () => {
  it('creates a sandbox agent with a negative id and no on-chain rows', async () => {
    mockCreateQueries(0)
    const res = await request(makeApp())
      .post('/api/v1/sandbox/agents')
      .send({ name: 'Demo', endpoint: ENDPOINT, tags: ['demo'] })

    expect(res.status).toBe(201)
    expect(res.body.agent).toMatchObject({ id: -3, endpoint: ENDPOINT, status: 'sandbox' })
    expect(res.body.probe).toBeNull()

    const insert = queryMock.mock.calls.find(([sql]) => String(sql).includes('INSERT INTO agents'))
    expect(String(insert?.[0])).toContain("-NEXTVAL('agents_id_seq')")
    expect(String(insert?.[0])).toContain("'sandbox'")
    expect(insert?.[1][0]).toBe(TENANT.walletAddress)
    expect(JSON.parse(insert?.[1][7])).toEqual({ endpoint: ENDPOINT, protocol: 'mcp' })
  })

  it('rejects creation when the tenant already has 3 sandbox agents', async () => {
    mockCreateQueries(3)
    const res = await request(makeApp())
      .post('/api/v1/sandbox/agents')
      .send({ name: 'Demo', endpoint: ENDPOINT })

    expect(res.status).toBe(403)
    expect(res.body).toMatchObject({ error: 'SANDBOX_LIMIT_REACHED', limit: 3, used: 3 })
  })

  it('requires a name', async () => {
    mockCreateQueries(0)
    const res = await request(makeApp()).post('/api/v1/sandbox/agents').send({ endpoint: ENDPOINT })
    expect(res.status).toBe(400)
    expect(res.body.error).toBe('INVALID_NAME')
  })

  it('rejects non-https endpoints', async () => {
    mockCreateQueries(0)
    const res = await request(makeApp())
      .post('/api/v1/sandbox/agents')
      .send({ name: 'Demo', endpoint: 'http://mcp.example.com/mcp' })

    expect(res.status).toBe(400)
    expect(res.body.error).toBe('ENDPOINT_BLOCKED')
  })

  it('rejects private IP literals and loopback hosts', async () => {
    mockCreateQueries(0)
    for (const endpoint of ['https://127.0.0.1/mcp', 'https://10.0.0.5/mcp', 'https://localhost/mcp']) {
      const res = await request(makeApp()).post('/api/v1/sandbox/agents').send({ name: 'Demo', endpoint })
      expect(res.status).toBe(400)
      expect(res.body.error).toBe('ENDPOINT_BLOCKED')
    }
  })

  it('rejects hostnames resolving to private addresses', async () => {
    mockCreateQueries(0)
    lookupMock.mockResolvedValue([{ address: '192.168.1.20', family: 4 }])
    const res = await request(makeApp())
      .post('/api/v1/sandbox/agents')
      .send({ name: 'Demo', endpoint: 'https://evil.example.com/mcp' })

    expect(res.status).toBe(400)
    expect(res.body.error).toBe('ENDPOINT_BLOCKED')
    expect(res.body.message).toContain('192.168.1.20')
  })

  it('classifies DNS resolution failures as ENDPOINT_BLOCKED', async () => {
    mockCreateQueries(0)
    lookupMock.mockRejectedValue(Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' }))
    const res = await request(makeApp())
      .post('/api/v1/sandbox/agents')
      .send({ name: 'Demo', endpoint: 'https://nope.example.com/mcp' })

    expect(res.status).toBe(400)
    expect(res.body.error).toBe('ENDPOINT_BLOCKED')
  })
})

describe('POST /api/v1/sandbox/agents/:id/probe', () => {
  it('returns tool counts on a healthy MCP endpoint', async () => {
    mockProbeQueries()
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(jsonResponse({ jsonrpc: '2.0', id: 1, result: { serverInfo: { name: 'demo' } } }))
        .mockResolvedValueOnce(
          jsonResponse({
            jsonrpc: '2.0',
            id: 2,
            result: { tools: [{ name: 'a', annotations: { readOnlyHint: true } }, { name: 'b' }] },
          })
        )
    )

    const res = await request(makeApp()).post('/api/v1/sandbox/agents/-3/probe')

    expect(res.status).toBe(200)
    expect(res.body.probe).toMatchObject({
      ok: true,
      toolCount: 2,
      readOnlyToolCount: 1,
      serverName: 'demo',
    })
    const update = queryMock.mock.calls.find(([sql]) => String(sql).includes('UPDATE agents'))
    expect(JSON.parse(update?.[1][1])).toMatchObject({ probe: { ok: true, toolCount: 2 } })
    // 语义断言：写入后的 sandbox_state 中 probe 结果正确，而不只是 UPDATE 参数形状正确。
    expect(readPersistedSandboxState()).toMatchObject({
      endpoint: ENDPOINT,
      probe: { ok: true, toolCount: 2 },
    })
  })

  it('classifies an empty tools/list as no_tools', async () => {
    mockProbeQueries()
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(jsonResponse({ jsonrpc: '2.0', id: 1, result: { serverInfo: { name: 'demo' } } }))
        .mockResolvedValueOnce(jsonResponse({ jsonrpc: '2.0', id: 2, result: { tools: [] } }))
    )

    const res = await request(makeApp()).post('/api/v1/sandbox/agents/-3/probe')
    expect(res.status).toBe(200)
    expect(res.body.probe).toMatchObject({ ok: false, errorCode: 'no_tools' })
  })

  it('classifies non JSON-RPC bodies as not_mcp', async () => {
    mockProbeQueries()
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValueOnce(
        new Response('<html>not mcp</html>', { status: 200, headers: { 'content-type': 'text/html' } })
      )
    )

    const res = await request(makeApp()).post('/api/v1/sandbox/agents/-3/probe')
    expect(res.body.probe).toMatchObject({ ok: false, errorCode: 'not_mcp' })
  })

  it('classifies redirects and error statuses as http_error', async () => {
    mockProbeQueries()
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: 'https://elsewhere' } }))
    )
    const redirect = await request(makeApp()).post('/api/v1/sandbox/agents/-3/probe')
    expect(redirect.body.probe).toMatchObject({ ok: false, errorCode: 'http_error' })
    expect(redirect.body.probe.errorDetail).toContain('redirect')

    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(new Response(null, { status: 500 })))
    const failure = await request(makeApp()).post('/api/v1/sandbox/agents/-3/probe')
    expect(failure.body.probe).toMatchObject({ ok: false, errorCode: 'http_error' })
  })

  it('classifies DNS failures raised by fetch', async () => {
    mockProbeQueries()
    vi.stubGlobal(
      'fetch',
      vi.fn().mockRejectedValue(
        new TypeError('fetch failed', { cause: Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' }) })
      )
    )

    const res = await request(makeApp()).post('/api/v1/sandbox/agents/-3/probe')
    expect(res.body.probe).toMatchObject({ ok: false, errorCode: 'dns_failed' })
  })

  it('classifies timeouts and connection errors as connect_failed', async () => {
    mockProbeQueries()
    const timeout = Object.assign(new Error('timeout'), { name: 'TimeoutError' })
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(timeout))
    const res = await request(makeApp()).post('/api/v1/sandbox/agents/-3/probe')
    expect(res.body.probe).toMatchObject({ ok: false, errorCode: 'connect_failed' })

    vi.stubGlobal(
      'fetch',
      vi.fn().mockRejectedValue(
        new TypeError('fetch failed', { cause: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }) })
      )
    )
    const refused = await request(makeApp()).post('/api/v1/sandbox/agents/-3/probe')
    expect(refused.body.probe).toMatchObject({ ok: false, errorCode: 'connect_failed' })
  })

  it('blocks probing a stored private endpoint without calling fetch', async () => {
    mockProbeQueries({ sandbox_state: { endpoint: 'https://10.1.2.3/mcp' } })
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)

    const res = await request(makeApp()).post('/api/v1/sandbox/agents/-3/probe')
    expect(res.body.probe).toMatchObject({ ok: false, errorCode: 'blocked' })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('returns 404 for unknown ids and 403 for other owners', async () => {
    queryMock.mockResolvedValueOnce({ rows: [] })
    const missing = await request(makeApp()).post('/api/v1/sandbox/agents/-9/probe')
    expect(missing.status).toBe(404)

    mockProbeQueries({ owner: '0xdef0000000000000000000000000000000000002' })
    const forbidden = await request(makeApp()).post('/api/v1/sandbox/agents/-3/probe')
    expect(forbidden.status).toBe(403)
    expect(forbidden.body.error).toBe('NOT_OWNER')
  })

  it('returns 409 once the sandbox has been published', async () => {
    mockProbeQueries({ superseded_by: 12 })
    const res = await request(makeApp()).post('/api/v1/sandbox/agents/-3/probe')
    expect(res.status).toBe(409)
    expect(res.body.error).toBe('ALREADY_PUBLISHED')
  })
})

// ── M2：列表 ────────────────────────────────────────────────────────────────

describe('GET /api/v1/sandbox/agents', () => {
  it('lists the caller’s sandbox agents with endpoint and last probe', async () => {
    queryMock.mockResolvedValue({
      rows: [
        {
          id: -3,
          name: 'Demo',
          description: 'd',
          category: 'other',
          tags: ['a'],
          capabilities: [],
          skills: [],
          sandbox_state: { endpoint: ENDPOINT, protocol: 'mcp', probe: { ok: true, toolCount: 2 } },
          superseded_by: null,
          created_at: '2026-11-06T00:00:00Z',
        },
      ],
    })

    const res = await request(makeApp()).get('/api/v1/sandbox/agents')

    expect(res.status).toBe(200)
    expect(res.body.limit).toBe(3)
    expect(res.body.agents[0]).toMatchObject({
      id: -3,
      endpoint: ENDPOINT,
      protocol: 'mcp',
      probe: { ok: true, toolCount: 2 },
      supersededBy: null,
    })
    expect(queryMock.mock.calls[0][1]).toEqual([TENANT.walletAddress])
  })
})

// ── M2：只读自测 ────────────────────────────────────────────────────────────

describe('POST /api/v1/sandbox/agents/:id/test', () => {
  it('replays tools/list without consuming tenant quota', async () => {
    mockProbeQueries()
    const fetchMock = vi.fn().mockResolvedValueOnce(
      jsonResponse({
        jsonrpc: '2.0',
        id: 1,
        result: { tools: [{ name: 'search', annotations: { readOnlyHint: true } }] },
      })
    )
    vi.stubGlobal('fetch', fetchMock)

    const res = await request(makeApp()).post('/api/v1/sandbox/agents/-3/test').send({ method: 'tools/list' })

    expect(res.status).toBe(200)
    expect(res.body.tools).toHaveLength(1)
    expect(res.body.request).toMatchObject({ method: 'tools/list' })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('blocks tools/call when the tool does not declare readOnlyHint', async () => {
    mockProbeQueries()
    const fetchMock = vi.fn().mockResolvedValueOnce(
      jsonResponse({
        jsonrpc: '2.0',
        id: 1,
        result: { tools: [{ name: 'write_note' }, { name: 'search', annotations: { readOnlyHint: true } }] },
      })
    )
    vi.stubGlobal('fetch', fetchMock)

    const res = await request(makeApp())
      .post('/api/v1/sandbox/agents/-3/test')
      .send({ method: 'tools/call', tool: 'write_note', arguments: { text: 'x' } })

    expect(res.status).toBe(403)
    expect(res.body.error).toBe('SANDBOX_READ_ONLY')
    expect(fetchMock).toHaveBeenCalledTimes(1) // 只拉了 tools/list，没有真正调用
  })

  it('calls a read-only tool and returns its text', async () => {
    mockProbeQueries()
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        jsonResponse({
          jsonrpc: '2.0',
          id: 1,
          result: { tools: [{ name: 'search', annotations: { readOnlyHint: true } }] },
        })
      )
      .mockResolvedValueOnce(
        jsonResponse({
          jsonrpc: '2.0',
          id: 2,
          result: { content: [{ type: 'text', text: 'hello from sandbox' }] },
        })
      )
    vi.stubGlobal('fetch', fetchMock)

    const res = await request(makeApp())
      .post('/api/v1/sandbox/agents/-3/test')
      .send({ method: 'tools/call', tool: 'search', arguments: { q: 'hi' } })

    expect(res.status).toBe(200)
    expect(res.body.text).toBe('hello from sandbox')
    const second = JSON.parse(String(fetchMock.mock.calls[1][1].body))
    expect(second).toMatchObject({ method: 'tools/call', params: { name: 'search', arguments: { q: 'hi' } } })
  })

  it('returns 404 for an unknown tool', async () => {
    mockProbeQueries()
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValueOnce(
        jsonResponse({ jsonrpc: '2.0', id: 1, result: { tools: [{ name: 'search', annotations: { readOnlyHint: true } }] } })
      )
    )

    const res = await request(makeApp())
      .post('/api/v1/sandbox/agents/-3/test')
      .send({ method: 'tools/call', tool: 'nope' })

    expect(res.status).toBe(404)
    expect(res.body.error).toBe('TOOL_NOT_FOUND')
  })

  it('maps upstream failures to readable codes', async () => {
    mockProbeQueries()
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(new Response(null, { status: 500 })))

    const res = await request(makeApp()).post('/api/v1/sandbox/agents/-3/test').send({ method: 'tools/list' })
    expect(res.status).toBe(502)
    expect(res.body.error).toBe('http_error')
  })

  it('enforces ownership and published state', async () => {
    mockProbeQueries({ owner: '0xdef0000000000000000000000000000000000002' })
    const forbidden = await request(makeApp()).post('/api/v1/sandbox/agents/-3/test').send({ method: 'tools/list' })
    expect(forbidden.status).toBe(403)
    expect(forbidden.body.error).toBe('NOT_OWNER')

    mockProbeQueries({ superseded_by: 12 })
    const published = await request(makeApp()).post('/api/v1/sandbox/agents/-3/test').send({ method: 'tools/list' })
    expect(published.status).toBe(409)
    expect(published.body.error).toBe('ALREADY_PUBLISHED')
  })

  it('allows 20 self-tests then rate limits at the per-minute cap', async () => {
    // 独立钱包，避免污染其他用例的限速计数；沙盒 owner 同步成该钱包。
    const wallet = '0xfeed000000000000000000000000000000000099'
    mockProbeQueries({ owner: wallet })
    // Response body 只能消费一次：每次请求都要新造一个。
    vi.stubGlobal('fetch', vi.fn().mockImplementation(async () =>
      jsonResponse({ jsonrpc: '2.0', id: 1, result: { tools: [{ name: 'a', annotations: { readOnlyHint: true } }] } })
    ))

    for (let i = 0; i < 20; i += 1) {
      const ok = await request(makeApp(wallet)).post('/api/v1/sandbox/agents/-3/test').send({ method: 'tools/list' })
      expect(ok.status).toBe(200)
    }
    for (let i = 20; i < 30; i += 1) {
      const ok = await request(makeApp(wallet)).post('/api/v1/sandbox/agents/-3/test').send({ method: 'tools/list' })
      expect(ok.status).toBe(200)
    }
    const limited = await request(makeApp(wallet)).post('/api/v1/sandbox/agents/-3/test').send({ method: 'tools/list' })
    expect(limited.status).toBe(429)
    expect(limited.body).toMatchObject({ error: 'RATE_LIMITED', limit: 30 })
    expect(limited.headers['retry-after']).toBeTruthy()
  })

  it('records every upstream self-test in sandbox_test_runs', async () => {
    mockProbeQueries()
    vi.stubGlobal(
      'fetch',
      vi.fn()
        .mockResolvedValueOnce(
          jsonResponse({ jsonrpc: '2.0', id: 1, result: { tools: [{ name: 'search', annotations: { readOnlyHint: true } }] } })
        )
        .mockResolvedValueOnce(
          jsonResponse({ jsonrpc: '2.0', id: 2, result: { content: [{ type: 'text', text: 'ok' }] } })
        )
    )

    const res = await request(makeApp())
      .post('/api/v1/sandbox/agents/-3/test')
      .send({ method: 'tools/call', tool: 'search', arguments: { q: 'hi' } })
    expect(res.status).toBe(200)

    const insert = queryMock.mock.calls.find(([sql]) => String(sql).includes('INSERT INTO sandbox_test_runs'))
    expect(insert).toBeTruthy()
    expect(insert?.[1]).toEqual([
      -3, '0xabc0000000000000000000000000000000000001', 'tools/call', 'search',
      true, expect.any(Number), null, 'self',
      '{"q":"hi"}',
      expect.stringContaining('"text":"ok"'),
    ])
  })
})

// ── M4：上线预检 + 迁移 ─────────────────────────────────────────────────────

const PAYOUT = '0x9999999999999999999999999999999999999999'

function sandboxRow(overrides: Record<string, unknown> = {}) {
  return {
    id: -3,
    owner: '0xabc0000000000000000000000000000000000001',
    name: 'Demo',
    sandbox_state: {
      endpoint: ENDPOINT,
      protocol: 'mcp',
      probe: { ok: true, toolCount: 2, readOnlyToolCount: 1 },
      payoutAddress: PAYOUT,
      priceUsdCents: 5,
    },
    superseded_by: null,
    ...overrides,
  }
}

function mockM4Queries(opts: { agent?: Record<string, unknown>; okCalls?: number; target?: Record<string, unknown> | null; hasLlmKey?: boolean } = {}) {
  queryMock.mockImplementation(async (sql: string) => {
    if (String(sql).includes('JOIN tenant_api_keys')) return { rows: opts.hasLlmKey ? [{}] : [] }
    if (String(sql).includes('FROM sandbox_test_runs')) return { rows: [{ ok_calls: opts.okCalls ?? 3 }] }
    if (String(sql).includes('FROM agents') && String(sql).includes("source = 'sandbox'")) {
      return { rows: [sandboxRow(opts.agent)] }
    }
    if (String(sql).includes('FROM agents') && String(sql).includes('is_active = true')) {
      return { rows: opts.target ? [opts.target] : [] }
    }
    return { rows: [] }
  })
}

describe('GET /api/v1/sandbox/agents/:id/preflight', () => {
  it('passes all five checks when probe, self-tests, payout and price are in place', async () => {
    mockM4Queries()
    const res = await request(makeApp()).get('/api/v1/sandbox/agents/-3/preflight')

    expect(res.status).toBe(200)
    expect(res.body.ready).toBe(true)
    expect(res.body.checks.map((c: { key: string }) => c.key)).toEqual([
      'probe', 'read_only_tool', 'self_tests', 'payout_address', 'pricing',
    ])
    expect(res.body.checks.every((c: { ok: boolean }) => c.ok)).toBe(true)
    // 默认 mock 没有 tenant_api_keys → 游客调用不可用，仅警告、不阻断上线。
    expect(res.body.warnings).toEqual([{ key: 'llm_key', detail: 'missing' }])
  })

  it('omits the LLM key warning when the owner has an active key', async () => {
    mockM4Queries({ hasLlmKey: true })
    const res = await request(makeApp()).get('/api/v1/sandbox/agents/-3/preflight')

    expect(res.status).toBe(200)
    expect(res.body.ready).toBe(true)
    expect(res.body.warnings).toEqual([])
  })

  it('reports not ready when the probe failed and payout/price are missing', async () => {
    mockM4Queries({
      okCalls: 1,
      agent: { sandbox_state: { endpoint: ENDPOINT, probe: { ok: false, errorCode: 'connect_failed' } } },
    })
    const res = await request(makeApp()).get('/api/v1/sandbox/agents/-3/preflight')

    expect(res.status).toBe(200)
    expect(res.body.ready).toBe(false)
    const byKey = Object.fromEntries((res.body.checks as { key: string; ok: boolean }[]).map((c) => [c.key, c.ok]))
    expect(byKey).toEqual({
      probe: false,
      read_only_tool: false,
      self_tests: false,
      payout_address: false,
      pricing: false,
    })
  })

  it('rejects other owners and published sandboxes', async () => {
    mockM4Queries({ agent: { owner: '0xdef0000000000000000000000000000000000002' } })
    const forbidden = await request(makeApp()).get('/api/v1/sandbox/agents/-3/preflight')
    expect(forbidden.status).toBe(403)

    mockM4Queries({ agent: { superseded_by: 12 } })
    const published = await request(makeApp()).get('/api/v1/sandbox/agents/-3/preflight')
    expect(published.status).toBe(409)
    expect(published.body.error).toBe('ALREADY_PUBLISHED')
  })
})

describe('PATCH /api/v1/sandbox/agents/:id', () => {
  it('stores payout address and per-call price, then returns the refreshed preflight', async () => {
    mockM4Queries({ agent: { sandbox_state: { endpoint: ENDPOINT, probe: { ok: true, readOnlyToolCount: 1 } } } })
    const res = await request(makeApp())
      .patch('/api/v1/sandbox/agents/-3')
      .send({ payoutAddress: PAYOUT, priceUsdCents: 250 })

    expect(res.status).toBe(200)
    const update = queryMock.mock.calls.find(([sql]) => String(sql).includes('UPDATE agents'))
    expect(JSON.parse(update?.[1][1])).toEqual({ payoutAddress: PAYOUT, priceUsdCents: 250 })
    expect(res.body.ready).toBe(true)
    expect(res.body.checks.find((c: { key: string }) => c.key === 'pricing').detail).toBe('$2.50')
  })

  it('rejects malformed payout addresses and non-integer prices', async () => {
    mockM4Queries()
    const badAddress = await request(makeApp()).patch('/api/v1/sandbox/agents/-3').send({ payoutAddress: '0x1234' })
    expect(badAddress.status).toBe(400)
    expect(badAddress.body.error).toBe('INVALID_PAYOUT_ADDRESS')

    const badPrice = await request(makeApp()).patch('/api/v1/sandbox/agents/-3').send({ priceUsdCents: 1.5 })
    expect(badPrice.status).toBe(400)
    expect(badPrice.body.error).toBe('INVALID_PRICE')
  })
})

describe('POST /api/v1/sandbox/agents/:id/publish', () => {
  it('refuses to publish while the preflight is incomplete', async () => {
    mockM4Queries({ okCalls: 2 })
    const res = await request(makeApp())
      .post('/api/v1/sandbox/agents/-3/publish')
      .send({ chain: 'bsc', agentId: 42 })

    expect(res.status).toBe(409)
    expect(res.body.error).toBe('PREFLIGHT_INCOMPLETE')
    expect(res.body.checks).toHaveLength(5)
    expect(queryMock.mock.calls.some(([sql]) => String(sql).includes('SET superseded_by'))).toBe(false)
  })

  it('marks the sandbox as superseded and keeps its logs', async () => {
    mockM4Queries({ target: { id: 42, owner: TENANT.walletAddress } })
    const res = await request(makeApp())
      .post('/api/v1/sandbox/agents/-3/publish')
      .send({ chain: 'bsc', agentId: 42 })

    expect(res.status).toBe(200)
    expect(res.body).toEqual({ sandboxId: -3, published: { chain: 'bsc', agentId: 42 }, logsKept: true })
    const update = queryMock.mock.calls.find(([sql]) => String(sql).includes('SET superseded_by'))
    expect(update?.[1]).toEqual([-3, 42])
    expect(queryMock.mock.calls.some(([sql]) => String(sql).includes('DELETE FROM'))).toBe(false)
  })

  it('validates the chain/id and the target ownership', async () => {
    mockM4Queries()
    const badChain = await request(makeApp()).post('/api/v1/sandbox/agents/-3/publish').send({ chain: 'sandbox', agentId: 42 })
    expect(badChain.status).toBe(400)
    expect(badChain.body.error).toBe('INVALID_CHAIN')

    const missing = await request(makeApp()).post('/api/v1/sandbox/agents/-3/publish').send({ chain: 'bsc', agentId: 42 })
    expect(missing.status).toBe(404)
    expect(missing.body.error).toBe('TARGET_AGENT_NOT_FOUND')

    mockM4Queries({ target: { id: 42, owner: '0xdef0000000000000000000000000000000000002' } })
    const forbidden = await request(makeApp()).post('/api/v1/sandbox/agents/-3/publish').send({ chain: 'bsc', agentId: 42 })
    expect(forbidden.status).toBe(403)
    expect(forbidden.body.error).toBe('TARGET_NOT_OWNED')
  })
})

// ── M5：调用流水 ────────────────────────────────────────────────────────────

function mockFlowsQueries(opts: { agent?: Record<string, unknown>; trial?: unknown[]; paid?: unknown[] } = {}) {
  queryMock.mockImplementation(async (sql: string) => {
    if (String(sql).includes('FROM sandbox_test_runs')) return { rows: opts.trial ?? [] }
    if (String(sql).includes('FROM a2a_pay_log')) return { rows: opts.paid ?? [] }
    if (String(sql).includes('FROM agents') && String(sql).includes("source = 'sandbox'")) {
      return { rows: [sandboxRow(opts.agent)] }
    }
    return { rows: [] }
  })
}

describe('GET /api/v1/sandbox/agents/:id/flows', () => {
  it('returns only trial self-tests before publishing', async () => {
    mockFlowsQueries({
      trial: [
        {
          id: 7,
          method: 'tools/call',
          tool: 'search',
          ok: true,
          latency_ms: 31,
          error_code: null,
          request: '{"q":"hi"}',
          response: '{"result":{"content":[]}}',
          created_at: '2026-11-06T10:00:00Z',
        },
      ],
    })
    const res = await request(makeApp()).get('/api/v1/sandbox/agents/-3/flows')

    expect(res.status).toBe(200)
    expect(res.body.publishedAgentId).toBeNull()
    expect(res.body.trial[0]).toMatchObject({
      method: 'tools/call',
      tool: 'search',
      ok: true,
      latencyMs: 31,
      request: '{"q":"hi"}',
      response: '{"result":{"content":[]}}',
    })
    expect(res.body.paid).toEqual([])
    expect(queryMock.mock.calls.some(([sql]) => String(sql).includes('FROM a2a_pay_log'))).toBe(false)
  })

  it('selects request/response columns so payloads can be expanded', async () => {
    mockFlowsQueries()
    const res = await request(makeApp()).get('/api/v1/sandbox/agents/-3/flows')

    expect(res.status).toBe(200)
    const trialQuery = queryMock.mock.calls.find(([sql]) => String(sql).includes('FROM sandbox_test_runs'))
    const sql = String(trialQuery?.[0] ?? '')
    const select = sql.slice(sql.indexOf('SELECT'), sql.indexOf('FROM sandbox_test_runs'))
    expect(select).toMatch(/\brequest\b/)
    expect(select).toMatch(/\bresponse\b/)
  })

  it('appends paid calls (amount + txHash) after publishing', async () => {
    mockFlowsQueries({
      agent: { superseded_by: 42 },
      trial: [{ id: 7, method: 'tools/list', tool: null, ok: true, latency_ms: 12, error_code: null, created_at: '2026-11-06T10:00:00Z' }],
      paid: [
        {
          id: 3,
          payer: '0xAbC0000000000000000000000000000000000001',
          amount_wei: '120000',
          token: '0x55d398326f99059ff775485246999027b3197955',
          rail: 'sessionKey',
          ref_id: 'task:9',
          price_usd_cents: 12,
          chain: 'bsc',
          tx_hash: '0xdeadbeef',
          user_op_hash: '0xop',
          created_at: '2026-11-06T11:00:00Z',
        },
      ],
    })
    const res = await request(makeApp()).get('/api/v1/sandbox/agents/-3/flows')

    expect(res.status).toBe(200)
    expect(res.body.publishedAgentId).toBe(42)
    expect(res.body.paid[0]).toMatchObject({
      payer: '0xAbC0000000000000000000000000000000000001',
      amountWei: '120000',
      priceUsdCents: 12,
      chain: 'bsc',
      txHash: '0xdeadbeef',
    })
    const paidQuery = queryMock.mock.calls.find(([sql]) => String(sql).includes('FROM a2a_pay_log'))
    expect(paidQuery?.[1]).toEqual([42, '__pending__', 50])
  })

  it('enforces ownership and validates the limit', async () => {
    mockFlowsQueries({ agent: { owner: '0xdef0000000000000000000000000000000000002' } })
    const forbidden = await request(makeApp()).get('/api/v1/sandbox/agents/-3/flows')
    expect(forbidden.status).toBe(403)

    mockFlowsQueries()
    const badLimit = await request(makeApp()).get('/api/v1/sandbox/agents/-3/flows?limit=999')
    expect(badLimit.status).toBe(400)
    expect(badLimit.body.error).toBe('INVALID_LIMIT')

    const missing = await request(makeApp()).get('/api/v1/sandbox/agents/3/flows')
    expect(missing.status).toBe(400)
  })
})

// ── M3：限次试用链接 ────────────────────────────────────────────────────────

const TRIAL_LINK = {
  id: 7,
  token: 'abcdefghijklmnopqrstuvwxyz123456',
  max_calls: 20,
  used_calls: 4,
  expires_at: '2026-11-13T00:00:00.000Z',
  revoked_at: null,
  created_at: '2026-11-06T00:00:00.000Z',
}

function mockTrialLinkQueries(rows: Record<string, unknown>[] = [TRIAL_LINK]) {
  queryMock.mockImplementation(async (sql: string) => {
    const text = String(sql)
    if (text.includes('FROM agents') && text.includes("source = 'sandbox'")) {
      return {
        rows: [
          {
            id: -3,
            owner: '0xabc0000000000000000000000000000000000001',
            name: 'Demo',
            sandbox_state: { endpoint: ENDPOINT, protocol: 'mcp' },
            superseded_by: null,
          },
        ],
      }
    }
    if (text.includes('INSERT INTO sandbox_trial_links')) return { rows: [{ ...TRIAL_LINK, used_calls: 0 }] }
    if (text.includes('UPDATE sandbox_trial_links')) {
      return { rows: rows.map((row) => ({ ...row, revoked_at: '2026-11-06T01:00:00.000Z' })) }
    }
    if (text.includes('FROM sandbox_trial_links')) return { rows }
    return { rows: [] }
  })
}

describe('POST /api/v1/sandbox/agents/:id/trial-links', () => {
  it('creates a 20-call / 7-day link with an unguessable token', async () => {
    mockTrialLinkQueries()
    const res = await request(makeApp()).post('/api/v1/sandbox/agents/-3/trial-links')

    expect(res.status).toBe(201)
    expect(res.body.link).toMatchObject({ maxCalls: 20, usedCalls: 0, remaining: 20, revokedAt: null })
    expect(res.body.link.url).toMatch(/\/api\/v1\/trial\/[A-Za-z0-9_-]{32}$/)

    const insert = queryMock.mock.calls.find(([sql]) => String(sql).includes('INSERT INTO sandbox_trial_links'))
    expect(String(insert?.[0])).toContain("INTERVAL '7 days'")
    expect(insert?.[1][0]).toMatch(/^[A-Za-z0-9_-]{32}$/)
    expect(insert?.[1].slice(1)).toEqual([-3, '0xabc0000000000000000000000000000000000001', 20])
  })

  it('is closed once the sandbox has been published', async () => {
    mockTrialLinkQueries()
    mockProbeQueries({ superseded_by: 42 })
    const res = await request(makeApp()).post('/api/v1/sandbox/agents/-3/trial-links')
    expect(res.status).toBe(409)
    expect(res.body.error).toBe('ALREADY_PUBLISHED')
  })
})

describe('GET /api/v1/sandbox/agents/:id/trial-links', () => {
  it('lists links with used / remaining calls', async () => {
    mockTrialLinkQueries()
    const res = await request(makeApp()).get('/api/v1/sandbox/agents/-3/trial-links')

    expect(res.status).toBe(200)
    expect(res.body.links[0]).toMatchObject({
      id: 7,
      maxCalls: 20,
      usedCalls: 4,
      remaining: 16,
      expiresAt: '2026-11-13T00:00:00.000Z',
      revokedAt: null,
    })
    const query = queryMock.mock.calls.find(([sql]) => String(sql).includes('FROM sandbox_trial_links'))
    expect(query?.[1]).toEqual([-3, '0xabc0000000000000000000000000000000000001'])
  })
})

describe('DELETE /api/v1/sandbox/agents/:id/trial-links/:linkId', () => {
  it('revokes the link', async () => {
    mockTrialLinkQueries()
    const res = await request(makeApp()).delete('/api/v1/sandbox/agents/-3/trial-links/7')

    expect(res.status).toBe(200)
    expect(res.body.link.revokedAt).toBe('2026-11-06T01:00:00.000Z')
    const update = queryMock.mock.calls.find(([sql]) => String(sql).includes('UPDATE sandbox_trial_links'))
    expect(String(update?.[0])).toContain('revoked_at = COALESCE(revoked_at, NOW())')
    expect(update?.[1]).toEqual([7, -3, '0xabc0000000000000000000000000000000000001'])
  })

  it('validates the link id and returns 404 for unknown links', async () => {
    mockTrialLinkQueries()
    const bad = await request(makeApp()).delete('/api/v1/sandbox/agents/-3/trial-links/abc')
    expect(bad.status).toBe(400)
    expect(bad.body.error).toBe('INVALID_LINK_ID')

    mockTrialLinkQueries([])
    const missing = await request(makeApp()).delete('/api/v1/sandbox/agents/-3/trial-links/99')
    expect(missing.status).toBe(404)
    expect(missing.body.error).toBe('TRIAL_LINK_NOT_FOUND')
  })
})
