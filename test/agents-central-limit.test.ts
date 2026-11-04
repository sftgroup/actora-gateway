// ---------------------------------------------------------------------------
// Actora Gateway — T6 托管套餐：中心化 Agent 数量上限
// ---------------------------------------------------------------------------
// POST /api/v1/agents/central 在创建前按 plans.max_agents 校验「在架」数量，
// 超限返回 403 AGENT_LIMIT_REACHED 并提示升级；下架的 Agent 不占额度。
// ---------------------------------------------------------------------------
import { beforeEach, describe, expect, it, vi } from 'vitest'

const queryMock = vi.hoisted(() => vi.fn())

vi.mock('../src/lib/db', () => ({
  getPool: () => ({ query: queryMock }),
}))

vi.mock('../src/config', () => ({
  config: { fiatTokenUsdPrice: 1, jwtSecret: 'test-secret', sessionTtlSec: 3600 },
}))

vi.mock('../src/services/agent-spec', () => ({
  syncAgentSpecFromAgent: vi.fn(async () => undefined),
}))

// Express Router shape used by routes/agents-central.ts
vi.mock('express', () => {
  const router = () => {
    const r: any = { get: vi.fn(), post: vi.fn(), patch: vi.fn(), delete: vi.fn() }
    return r
  }
  return { Router: vi.fn(() => router()) }
})

import centralRouter from '../src/routes/agents-central'

const OWNER = '0x1234567890abcdef1234567890abcdef12345678'

function makeTenant(over: Record<string, unknown> = {}) {
  return {
    id: 't-1',
    walletAddress: OWNER,
    planId: 'p-1',
    planSlug: 'free',
    quotaDaily: 5000,
    quotaUsed: 0,
    quotaMonthly: 150000,
    maxAgents: 1,
    rateLimitRpm: 5,
    maxConcurrent: 1,
    status: 'active',
    kind: 'user',
    allowParallelTasks: null,
    planFeatures: null,
    ...over,
  } as any
}

function makeRes(): any {
  const res: any = { statusCode: 200, body: null }
  res.status = (code: number) => { res.statusCode = code; return res }
  res.json = (body: unknown) => { res.body = body; return res }
  return res
}

function makeReq(tenant: any, body: Record<string, unknown> = {}): any {
  return { tenant, query: {}, params: {}, body: { name: 'Test Agent', ...body } }
}

function getCreateHandler(): (req: any, res: any) => Promise<void> {
  const router = (centralRouter as any) as { post: ReturnType<typeof vi.fn> }
  const call = router.post.mock.calls.find((c: unknown[]) => c[0] === '/')
  expect(call).toBeDefined()
  return (call as unknown[])[1] as (req: any, res: any) => Promise<void>
}

beforeEach(() => {
  queryMock.mockReset()
  queryMock.mockImplementation((sql: string) => {
    if (sql.includes('COUNT(*)::int AS used FROM agents')) {
      return Promise.resolve({ rows: [{ used: 0 }] })
    }
    if (sql.startsWith('INSERT INTO agents')) {
      return Promise.resolve({ rows: [{ id: -7, owner: OWNER, name: 'Test Agent', is_active: true, source: 'central' }] })
    }
    return Promise.resolve({ rows: [] })
  })
})

describe('POST /api/v1/agents/central — 托管额度', () => {
  it('Free 档已托管 1 个 → 第 2 个被拒（403 AGENT_LIMIT_REACHED）且不写库', async () => {
    queryMock.mockImplementation((sql: string) => {
      if (sql.includes('COUNT(*)::int AS used FROM agents')) return Promise.resolve({ rows: [{ used: 1 }] })
      return Promise.resolve({ rows: [] })
    })

    const res = makeRes()
    await getCreateHandler()(makeReq(makeTenant()), res)

    expect(res.statusCode).toBe(403)
    expect(res.body.error).toBe('AGENT_LIMIT_REACHED')
    expect(res.body.limit).toBe(1)
    expect(res.body.used).toBe(1)
    expect(res.body.plan).toBe('free')
    const writes = queryMock.mock.calls.filter((c: unknown[]) => String(c[0]).startsWith('INSERT INTO agents'))
    expect(writes).toHaveLength(0)
  })

  it('Free 档已托管 0 个 → 创建成功（201）', async () => {
    const res = makeRes()
    await getCreateHandler()(makeReq(makeTenant()), res)

    expect(res.statusCode).toBe(201)
    expect(res.body.agent.id).toBe(-7)
  })

  it('Pro 档（5 个）已用 4 → 第 5 个允许创建', async () => {
    queryMock.mockImplementation((sql: string) => {
      if (sql.includes('COUNT(*)::int AS used FROM agents')) return Promise.resolve({ rows: [{ used: 4 }] })
      if (sql.startsWith('INSERT INTO agents')) return Promise.resolve({ rows: [{ id: -8 }] })
      return Promise.resolve({ rows: [] })
    })

    const res = makeRes()
    await getCreateHandler()(makeReq(makeTenant({ planSlug: 'pro', maxAgents: 5 })), res)

    expect(res.statusCode).toBe(201)
  })

  it('Pro 档已用 5 → 第 6 个被拒', async () => {
    queryMock.mockImplementation((sql: string) => {
      if (sql.includes('COUNT(*)::int AS used FROM agents')) return Promise.resolve({ rows: [{ used: 5 }] })
      return Promise.resolve({ rows: [] })
    })

    const res = makeRes()
    await getCreateHandler()(makeReq(makeTenant({ planSlug: 'pro', maxAgents: 5 })), res)

    expect(res.statusCode).toBe(403)
    expect(res.body.limit).toBe(5)
  })

  it('无套餐（maxAgents=0）按 Free 档兜底：已用 1 → 拒绝', async () => {
    queryMock.mockImplementation((sql: string) => {
      if (sql.includes('COUNT(*)::int AS used FROM agents')) return Promise.resolve({ rows: [{ used: 1 }] })
      return Promise.resolve({ rows: [] })
    })

    const res = makeRes()
    await getCreateHandler()(makeReq(makeTenant({ planId: '', planSlug: '', maxAgents: 0 })), res)

    expect(res.statusCode).toBe(403)
    expect(res.body.limit).toBe(1)
    expect(res.body.plan).toBe('free')
  })

  it('额度统计只计在架（is_active = true）的中心化 Agent', async () => {
    const res = makeRes()
    await getCreateHandler()(makeReq(makeTenant()), res)

    const countQuery = queryMock.mock.calls.find((c: unknown[]) => String(c[0]).includes('COUNT(*)::int AS used FROM agents'))
    expect(String((countQuery as unknown[])[0])).toContain("is_active = true")
    expect(String((countQuery as unknown[])[0])).toContain("source = 'central'")
  })
})
