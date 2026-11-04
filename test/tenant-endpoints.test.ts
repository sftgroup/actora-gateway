// Actora Gateway — T7 /api/v1/tenant/endpoints regression test.
// Owner-level endpoint aggregation: counts per status, latest probe time, and
// the wallet address is used as the owner filter.
import { describe, it, expect, vi, beforeEach } from 'vitest'

const queryMock = vi.hoisted(() => vi.fn())

vi.mock('../src/lib/db', () => ({
  getPool: () => ({ query: queryMock }),
}))

vi.mock('../src/middleware/rate-limiter', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../src/middleware/rate-limiter')>()
  return { ...mod, getRedis: vi.fn(() => null) }
})

vi.mock('../src/config', () => ({
  config: { masterEncryptionKey: 'test-key', jwtSecret: 'test-secret', sessionTtlSec: 3600 },
}))

// Express Router shape used by routes/tenant.ts
vi.mock('express', () => {
  const router = () => {
    const r: any = { get: vi.fn(), post: vi.fn(), delete: vi.fn() }
    return r
  }
  return { Router: vi.fn(() => router()) }
})

import tenantRouter from '../src/routes/tenant'

const WALLET = '0x1234567890abcdef1234567890abcdef12345678'

function makeReq(query: Record<string, unknown> = {}): any {
  return {
    tenant: { id: 't-1', walletAddress: WALLET },
    query,
    params: {},
    body: {},
  }
}

function makeRes(): any {
  const res: any = { json: vi.fn(), status: vi.fn() }
  res.status.mockReturnValue(res)
  return res
}

function getEndpointsHandler(): (req: any, res: any) => Promise<void> {
  const router = (tenantRouter as any) as { get: ReturnType<typeof vi.fn> }
  const call = router.get.mock.calls.find((c: unknown[]) => c[0] === '/endpoints')
  expect(call).toBeDefined()
  return (call as unknown[])[1] as (req: any, res: any) => Promise<void>
}

describe('GET /api/v1/tenant/endpoints — owner-level endpoint health', () => {
  beforeEach(() => {
    queryMock.mockReset()
  })

  it('counts statuses and reports the latest probe time', async () => {
    queryMock.mockResolvedValue({
      rows: [
        {
          chain: 'central', agent_id: '-2', kind: 'mcp', url: 'https://actora.codes/mcp',
          protocol_version: '2024-11-05', is_primary: true, status: 'live',
          probe_result: { ok: true }, probed_at: new Date('2026-11-04T08:00:00Z'),
          retry_after: null, agent_name: 'Demo', agent_source: 'central', agent_active: true,
        },
        {
          chain: 'bsc', agent_id: 7, kind: 'a2a', url: 'https://agent.example.com/a2a',
          protocol_version: '', is_primary: true, status: 'failed',
          probe_result: { ok: false, error: 'TIMEOUT' }, probed_at: new Date('2026-11-04T09:30:00Z'),
          retry_after: new Date('2026-11-05T09:30:00Z'), agent_name: 'Agent 7',
          agent_source: 'chain', agent_active: true,
        },
        {
          chain: 'bsc', agent_id: 7, kind: 'mcp', url: 'https://agent.example.com/mcp',
          protocol_version: '', is_primary: false, status: 'pending',
          probe_result: null, probed_at: null, retry_after: null,
          agent_name: 'Agent 7', agent_source: 'chain', agent_active: true,
        },
        {
          chain: 'bsc', agent_id: 8, kind: 'a2a', url: 'https://old.example.com/a2a',
          protocol_version: '', is_primary: true, status: 'delisted',
          probe_result: null, probed_at: null, retry_after: null,
          agent_name: 'Old', agent_source: 'chain', agent_active: false,
        },
      ],
    })

    const handler = getEndpointsHandler()
    const req = makeReq()
    const res = makeRes()
    await handler(req, res)

    expect(res.status).not.toHaveBeenCalled()
    const body = res.json.mock.calls[0][0]
    expect(body.summary).toEqual({
      total: 4,
      live: 1,
      failed: 1,
      pending: 1,
      delisted: 1,
      last_probe_at: '2026-11-04T09:30:00.000Z',
    })
    expect(body.endpoints[0]).toMatchObject({
      chain: 'central',
      agent_id: -2,
      kind: 'mcp',
      is_primary: true,
      status: 'live',
      agent_name: 'Demo',
      agent_active: true,
    })
    expect(body.endpoints[1].probe_result).toEqual({ ok: false, error: 'TIMEOUT' })
  })

  it('returns an all-zero summary when the owner has no endpoints', async () => {
    queryMock.mockResolvedValue({ rows: [] })

    const handler = getEndpointsHandler()
    const res = makeRes()
    await handler(makeReq(), res)

    const body = res.json.mock.calls[0][0]
    expect(body.summary).toEqual({
      total: 0, live: 0, failed: 0, pending: 0, delisted: 0, last_probe_at: null,
    })
    expect(body.endpoints).toEqual([])
  })

  it('filters by the tenant wallet and joins agents for ownership', async () => {
    queryMock.mockResolvedValue({ rows: [] })

    const handler = getEndpointsHandler()
    await handler(makeReq(), makeRes())

    expect(queryMock).toHaveBeenCalledTimes(1)
    const [sql, params] = queryMock.mock.calls[0] as [string, unknown[]]
    expect(sql).toContain('FROM agent_endpoints e')
    expect(sql).toContain('JOIN agents a')
    expect(sql).toContain('LOWER(a.owner) = LOWER($1)')
    expect(params).toEqual([WALLET])
  })
})
