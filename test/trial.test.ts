// ---------------------------------------------------------------------------
// Actora Gateway — 限次试用链接公开代理（M3）
// ---------------------------------------------------------------------------
// 覆盖：
//   · token 形态 / 不存在 / 已撤销 / 已过期 / 沙盒已上线 → 可读错误；
//   · tools/list 免费（不扣次数）、tools/call 必须只读且扣 1 次；
//   · 次数用尽 429；上游失败退回次数；
//   · 调用留痕 source='trial'（不计入上线预检）。
// ---------------------------------------------------------------------------

import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import express from 'express'
import request from 'supertest'

const queryMock = vi.hoisted(() => vi.fn())
const lookupMock = vi.hoisted(() => vi.fn())

vi.mock('../src/lib/db', () => ({ getPool: () => ({ query: queryMock }) }))
vi.mock('node:dns/promises', () => ({ lookup: lookupMock }))

import trialRouter from '../src/routes/trial'

const TOKEN = 'abcdefghijklmnopqrstuvwxyz123456'
const OWNER = '0xabc0000000000000000000000000000000000001'
const ENDPOINT = 'https://mcp.example.com/mcp'

function makeApp() {
  const app = express()
  app.use(express.json())
  app.use('/api/v1/trial', trialRouter)
  return app
}

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

function linkRow(overrides: Record<string, unknown> = {}) {
  return {
    id: '7',
    max_calls: 20,
    used_calls: 0,
    expires_at: new Date(Date.now() + 86_400_000).toISOString(),
    revoked_at: null,
    agent_id: -12,
    owner: OWNER,
    sandbox_state: { endpoint: ENDPOINT, protocol: 'mcp' },
    superseded_by: null,
    ...overrides,
  }
}

/** 按 SQL 分派：链接查询 → 占额度 → 回查 → 退额度 → 留痕。 */
function mockTrialQueries(
  link: Record<string, unknown> | null,
  opts: { reserveFails?: boolean; current?: Record<string, unknown> } = {}
) {
  queryMock.mockImplementation(async (sql: string) => {
    const text = String(sql)
    if (text.includes('FROM sandbox_trial_links l')) {
      return { rows: link ? [link] : [] }
    }
    if (text.includes('GREATEST')) return { rows: [] }
    if (text.includes('SET used_calls = used_calls + 1')) {
      if (opts.reserveFails) return { rows: [] }
      return {
        rows: [
          {
            used_calls: Number(link?.used_calls ?? 0) + 1,
            max_calls: Number(link?.max_calls ?? 20),
          },
        ],
      }
    }
    if (text.includes('SELECT used_calls, max_calls, expires_at, revoked_at')) {
      return { rows: [opts.current ?? link] }
    }
    return { rows: [] }
  })
}

beforeEach(() => {
  queryMock.mockReset()
  lookupMock.mockReset()
  lookupMock.mockResolvedValue([{ address: '93.184.216.34', family: 4 }])
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('POST /api/v1/trial/:token — 链接状态', () => {
  it('rejects malformed tokens without touching the database', async () => {
    const res = await request(makeApp()).post('/api/v1/trial/short').send({ method: 'tools/list' })
    expect(res.status).toBe(404)
    expect(res.body.error).toBe('TRIAL_NOT_FOUND')
    expect(queryMock).not.toHaveBeenCalled()
  })

  it('returns 404 for an unknown token', async () => {
    mockTrialQueries(null)
    const res = await request(makeApp()).post(`/api/v1/trial/${TOKEN}`).send({ method: 'tools/list' })
    expect(res.status).toBe(404)
    expect(res.body.error).toBe('TRIAL_NOT_FOUND')
  })

  it('returns 410 for a revoked link', async () => {
    mockTrialQueries(linkRow({ revoked_at: new Date().toISOString() }))
    const res = await request(makeApp()).post(`/api/v1/trial/${TOKEN}`).send({ method: 'tools/list' })
    expect(res.status).toBe(410)
    expect(res.body.error).toBe('TRIAL_REVOKED')
  })

  it('returns 410 for an expired link', async () => {
    mockTrialQueries(linkRow({ expires_at: new Date(Date.now() - 1000).toISOString() }))
    const res = await request(makeApp()).post(`/api/v1/trial/${TOKEN}`).send({ method: 'tools/list' })
    expect(res.status).toBe(410)
    expect(res.body.error).toBe('TRIAL_EXPIRED')
  })

  it('returns 410 once the sandbox has been published', async () => {
    mockTrialQueries(linkRow({ superseded_by: 42 }))
    const res = await request(makeApp()).post(`/api/v1/trial/${TOKEN}`).send({ method: 'tools/list' })
    expect(res.status).toBe(410)
    expect(res.body.error).toBe('TRIAL_PUBLISHED')
    expect(res.body.publishedAgentId).toBe(42)
  })
})

describe('POST /api/v1/trial/:token — 调用', () => {
  it('serves tools/list for free and reports remaining calls', async () => {
    mockTrialQueries(linkRow({ used_calls: 3 }))
    const fetchMock = vi.fn().mockResolvedValueOnce(
      jsonResponse({
        jsonrpc: '2.0',
        id: 1,
        result: { tools: [{ name: 'search', annotations: { readOnlyHint: true } }] },
      })
    )
    vi.stubGlobal('fetch', fetchMock)

    const res = await request(makeApp()).post(`/api/v1/trial/${TOKEN}`).send({ method: 'tools/list' })

    expect(res.status).toBe(200)
    expect(res.body.result.tools).toHaveLength(1)
    expect(res.body.trial).toMatchObject({ usedCalls: 3, maxCalls: 20, remaining: 17 })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const reserve = queryMock.mock.calls.find(([sql]) => String(sql).includes('SET used_calls = used_calls + 1'))
    expect(reserve).toBeUndefined()
  })

  it('blocks tools/call when the tool is not read-only', async () => {
    mockTrialQueries(linkRow())
    const fetchMock = vi.fn().mockResolvedValueOnce(
      jsonResponse({
        jsonrpc: '2.0',
        id: 1,
        result: { tools: [{ name: 'write_note' }] },
      })
    )
    vi.stubGlobal('fetch', fetchMock)

    const res = await request(makeApp())
      .post(`/api/v1/trial/${TOKEN}`)
      .send({ method: 'tools/call', tool: 'write_note', arguments: { text: 'x' } })

    expect(res.status).toBe(403)
    expect(res.body.error).toBe('SANDBOX_READ_ONLY')
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(queryMock.mock.calls.find(([sql]) => String(sql).includes('SET used_calls = used_calls + 1'))).toBeUndefined()
  })

  it('calls a read-only tool, consumes one call, and records source=trial', async () => {
    mockTrialQueries(linkRow({ used_calls: 3 }))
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
          result: { content: [{ type: 'text', text: 'hello' }] },
        })
      )
    vi.stubGlobal('fetch', fetchMock)

    const res = await request(makeApp())
      .post(`/api/v1/trial/${TOKEN}`)
      .send({ method: 'tools/call', tool: 'search', arguments: { q: 'hi' } })

    expect(res.status).toBe(200)
    expect(res.body.result.content[0].text).toBe('hello')
    expect(res.body.trial).toMatchObject({ usedCalls: 4, maxCalls: 20, remaining: 16 })

    const reserve = queryMock.mock.calls.find(([sql]) => String(sql).includes('SET used_calls = used_calls + 1'))
    expect(reserve?.[1]).toEqual(['7'])

    const insert = queryMock.mock.calls.find(([sql]) => String(sql).includes('INSERT INTO sandbox_test_runs'))
    expect(insert?.[1]).toEqual([
      -12, OWNER, 'tools/call', 'search', true, expect.any(Number), null, 'trial',
      '{"q":"hi"}',
      '{"jsonrpc":"2.0","id":2,"result":{"content":[{"type":"text","text":"hello"}]}}',
    ])
  })

  it('returns 429 when the link has no calls left', async () => {
    mockTrialQueries(linkRow({ used_calls: 20 }), { reserveFails: true })
    const fetchMock = vi.fn().mockResolvedValueOnce(
      jsonResponse({
        jsonrpc: '2.0',
        id: 1,
        result: { tools: [{ name: 'search', annotations: { readOnlyHint: true } }] },
      })
    )
    vi.stubGlobal('fetch', fetchMock)

    const res = await request(makeApp())
      .post(`/api/v1/trial/${TOKEN}`)
      .send({ method: 'tools/call', tool: 'search' })

    expect(res.status).toBe(429)
    expect(res.body).toMatchObject({ error: 'TRIAL_EXHAUSTED', maxCalls: 20, usedCalls: 20 })
    // 只拉过一次 tools/list 做只读校验（免费），没有发真正的 tools/call。
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(JSON.parse(String(fetchMock.mock.calls[0][1].body))).toMatchObject({ method: 'tools/list' })
  })

  it('refunds the call when the upstream request fails', async () => {
    mockTrialQueries(linkRow({ used_calls: 1 }))
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValueOnce(
          jsonResponse({
            jsonrpc: '2.0',
            id: 1,
            result: { tools: [{ name: 'search', annotations: { readOnlyHint: true } }] },
          })
        )
        .mockResolvedValueOnce(new Response(null, { status: 500 }))
    )

    const res = await request(makeApp())
      .post(`/api/v1/trial/${TOKEN}`)
      .send({ method: 'tools/call', tool: 'search' })

    expect(res.status).toBe(502)
    expect(res.body.error).toBe('http_error')
    expect(queryMock.mock.calls.find(([sql]) => String(sql).includes('GREATEST'))).toBeTruthy()
  })

  it('records failed upstream calls with the error code', async () => {
    mockTrialQueries(linkRow())
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(new Response(null, { status: 500 })))

    const res = await request(makeApp()).post(`/api/v1/trial/${TOKEN}`).send({ method: 'tools/list' })

    expect(res.status).toBe(502)
    const insert = queryMock.mock.calls.find(([sql]) => String(sql).includes('INSERT INTO sandbox_test_runs'))
    expect(insert?.[1]).toEqual([
      -12, OWNER, 'tools/list', null, false, expect.any(Number), 'http_error', 'trial',
      null,
      'HTTP 500',
    ])
  })
})
