// ---------------------------------------------------------------------------
// Actora Gateway — /internal/v1 G2 准入契约测试
// ---------------------------------------------------------------------------
// 核心断言：
//   1. 同一组入参，直接调用服务函数与走 HTTP 的 data 必须一致；
//   2. 用 U3 实际路径（本文件 U3_PATHS 常量）+ ORCHESTRATE_TOKEN 调用必须成功；
//   3. 读语义否定结果（granted=false / false）一律 200，而非 403；
//   4. 401 / 400 / 404 / 503 使用 G1 统一错误体与大写错误码。
// ---------------------------------------------------------------------------
import { beforeEach, describe, expect, it, vi } from 'vitest'
import express from 'express'
import request from 'supertest'

const state = vi.hoisted(() => ({
  agentExists: true,
  throwFor: null as string | null,
  sql: [] as string[],
}))

vi.mock('../src/config', () => ({
  config: {
    internalApiToken: 'test-internal-api-token',
    orchestrateToken: 'test-orchestrate-token',
    conversationServiceToken: 'test-conversation-token',
  },
}))

vi.mock('../src/lib/db', () => ({
  getPool: () => ({
    query: async (sql: string) => {
      state.sql.push(sql)
      return { rows: state.agentExists ? [{ '?column?': 1 }] : [] }
    },
  }),
}))

vi.mock('../src/services/agent-access', () => {
  const guard = (fn: string): void => {
    if (state.throwFor === fn) throw new Error(`${fn} downstream down`)
  }
  return {
    resolveAgentAccess: async (subscriber: string, agentId: number, chain?: string) => {
      guard('resolveAgentAccess')
      return { chain: chain ?? 'bsc', granted: subscriber === '0xowner' }
    },
    canAccessAgent: async (subscriber: string) => {
      guard('canAccessAgent')
      return subscriber === '0xowner'
    },
    filterAccessibleAgents: async (subscriber: string, candidates: unknown[]) => {
      guard('filterAccessibleAgents')
      return subscriber === '0xowner' ? candidates : []
    },
    listOwnedAgentIds: async (chain: string, owner: string) => {
      guard('listOwnedAgentIds')
      return owner === '0xowner' ? [7, 8] : []
    },
    resolveAccessSubject: (walletAddress: string, kind?: string, endUserId?: string) => {
      guard('resolveAccessSubject')
      if (kind === 'partner' && endUserId) return endUserId.toLowerCase()
      return walletAddress || 'unknown'
    },
  }
})

vi.mock('../src/services/subscription-access', () => ({
  hasSubscriptionAccess: async (subscriber: string) => {
    if (state.throwFor === 'hasSubscriptionAccess') throw new Error('payments down')
    return subscriber === '0xowner'
  },
}))

vi.mock('../src/services/free-agent', () => ({
  isFreeAgent: async (agentId: number) => {
    if (state.throwFor === 'isFreeAgent') throw new Error('db down')
    return agentId === 7
  },
}))

import router from '../src/routes/internal-agent-access'
import * as agentAccess from '../src/services/agent-access'
import * as subscriptionAccess from '../src/services/subscription-access'
import * as freeAgent from '../src/services/free-agent'

const app = express()
app.use(express.json())
app.use('/internal/v1', router)

// 与 U3 entries/u3-http-clients/contracts.ts 的 LIVE_MODULE_ENDPOINTS 对齐；
// U3 侧文件落地后由 G1 增加一条交叉校验（见 P1 合并顺序第 5 步）。
const U3_PATHS = {
  agentAccess: '/internal/v1/agent-access',
  freeAgent: '/internal/v1/free-agent',
  subscriptionAccess: '/internal/v1/subscription-access',
} as const

const TOKENS = {
  orchestrate: 'test-orchestrate-token',
  internalApi: 'test-internal-api-token',
  conversation: 'test-conversation-token',
}

function call(
  path: string,
  fn: string,
  args: Record<string, unknown>,
  token: string = TOKENS.orchestrate,
) {
  return request(app)
    .post(path)
    .set('X-Internal-Token', token)
    .set('X-Request-Id', '11111111-1111-4111-8111-111111111111')
    .send({ fn, args })
}

beforeEach(() => {
  state.agentExists = true
  state.throwFor = null
  state.sql = []
})

describe('G1 共享门禁', () => {
  it('缺少 X-Internal-Token → 401 INTERNAL_AUTH_MISSING，并回写 X-Request-Id', async () => {
    const res = await request(app)
      .post('/internal/v1/agent-access')
      .set('X-Request-Id', '22222222-2222-4222-8222-222222222222')
      .send({ fn: 'canAccessAgent', args: { subscriber: '0xowner', agentId: 7 } })
    expect(res.status).toBe(401)
    expect(res.headers['x-request-id']).toBe('22222222-2222-4222-8222-222222222222')
    expect(res.body).toMatchObject({
      error: {
        code: 'INTERNAL_AUTH_MISSING',
        requestId: '22222222-2222-4222-8222-222222222222',
        retryable: false,
      },
    })
  })

  it('token 错误 → 401 INTERNAL_AUTH_INVALID', async () => {
    const res = await call(
      '/internal/v1/free-agent',
      'isFreeAgent',
      { agentId: 7, chain: 'bsc' },
      'wrong-token',
    )
    expect(res.status).toBe(401)
    expect(res.body.error.code).toBe('INTERNAL_AUTH_INVALID')
  })

  it.each([
    ['ORCHESTRATE_TOKEN（U3 默认）', TOKENS.orchestrate],
    ['INTERNAL_API_TOKEN', TOKENS.internalApi],
    ['CONVERSATION_SERVICE_TOKEN', TOKENS.conversation],
  ])('接受 %s', async (_label, token) => {
    const res = await call(
      '/internal/v1/agent-access',
      'canAccessAgent',
      { subscriber: '0xowner', agentId: 7 },
      token,
    )
    expect(res.status).toBe(200)
    expect(res.body.data).toBe(true)
  })
})

describe('U3 客户端契约对齐（本轮返工核心验收）', () => {
  const u3Header = { 'X-Internal-Token': TOKENS.orchestrate }

  it('U3_PATHS.agentAccess 实际路径 + ORCHESTRATE_TOKEN → 200 且 granted 正确', async () => {
    expect(U3_PATHS.agentAccess).toBe('/internal/v1/agent-access')

    const granted = await request(app)
      .post(U3_PATHS.agentAccess)
      .set(u3Header)
      .send({ fn: 'resolveAgentAccess', args: { subscriber: '0xowner', agentId: 7 } })
    expect(granted.status).toBe(200)
    expect(granted.body).toMatchObject({ ok: true, data: { chain: 'bsc', granted: true } })

    const denied = await request(app)
      .post(U3_PATHS.agentAccess)
      .set(u3Header)
      .send({ fn: 'resolveAgentAccess', args: { subscriber: '0xstranger', agentId: 7 } })
    expect(denied.status).toBe(200)
    expect(denied.body).toMatchObject({ ok: true, data: { chain: 'bsc', granted: false } })
  })

  it('U3_PATHS.freeAgent 实际路径 + ORCHESTRATE_TOKEN → 200 且 isFree 正确', async () => {
    expect(U3_PATHS.freeAgent).toBe('/internal/v1/free-agent')

    const free = await request(app)
      .post(U3_PATHS.freeAgent)
      .set(u3Header)
      .send({ fn: 'isFreeAgent', args: { agentId: 7, chain: 'bsc' } })
    expect(free.status).toBe(200)
    expect(free.body).toMatchObject({ ok: true, data: true })

    const paid = await request(app)
      .post(U3_PATHS.freeAgent)
      .set(u3Header)
      .send({ fn: 'isFreeAgent', args: { agentId: 8, chain: 'bsc' } })
    expect(paid.status).toBe(200)
    expect(paid.body).toMatchObject({ ok: true, data: false })
  })

  it('U3_PATHS.subscriptionAccess 实际路径 + ORCHESTRATE_TOKEN → 200 且订阅态正确', async () => {
    expect(U3_PATHS.subscriptionAccess).toBe('/internal/v1/subscription-access')

    const active = await request(app)
      .post(U3_PATHS.subscriptionAccess)
      .set(u3Header)
      .send({ fn: 'hasSubscriptionAccess', args: { subscriber: '0xowner', agentId: 7 } })
    expect(active.status).toBe(200)
    expect(active.body).toMatchObject({ ok: true, data: true })

    const inactive = await request(app)
      .post(U3_PATHS.subscriptionAccess)
      .set(u3Header)
      .send({ fn: 'hasSubscriptionAccess', args: { subscriber: '0xstranger', agentId: 7 } })
    expect(inactive.status).toBe(200)
    expect(inactive.body).toMatchObject({ ok: true, data: false })
  })
})

describe('契约一致性：函数直调 vs HTTP（全部 200 读语义）', () => {
  const cases: Array<{
    name: string
    path: string
    fn: string
    args: Record<string, unknown>
    direct: () => Promise<unknown> | unknown
  }> = [
    {
      name: 'resolveAgentAccess（放行）',
      path: '/internal/v1/agent-access',
      fn: 'resolveAgentAccess',
      args: { subscriber: '0xowner', agentId: 7 },
      direct: () => agentAccess.resolveAgentAccess('0xowner', 7),
    },
    {
      name: 'resolveAgentAccess（拒绝，仍 200）',
      path: '/internal/v1/agent-access',
      fn: 'resolveAgentAccess',
      args: { subscriber: '0xstranger', agentId: 7 },
      direct: () => agentAccess.resolveAgentAccess('0xstranger', 7),
    },
    {
      name: 'resolveAgentAccess（显式 chain）',
      path: '/internal/v1/agent-access',
      fn: 'resolveAgentAccess',
      args: { subscriber: '0xowner', agentId: 7, chain: 'ethereum' },
      direct: () => agentAccess.resolveAgentAccess('0xowner', 7, 'ethereum'),
    },
    {
      name: 'canAccessAgent（拒绝，仍 200 + false）',
      path: '/internal/v1/agent-access',
      fn: 'canAccessAgent',
      args: { subscriber: '0xstranger', agentId: 7 },
      direct: () => agentAccess.canAccessAgent('0xstranger', 7),
    },
    {
      name: 'filterAccessibleAgents',
      path: '/internal/v1/agent-access',
      fn: 'filterAccessibleAgents',
      args: { subscriber: '0xowner', candidates: [{ id: 7 }, { id: 8 }] },
      direct: () => agentAccess.filterAccessibleAgents('0xowner', [{ id: 7 }, { id: 8 }]),
    },
    {
      name: 'listOwnedAgentIds',
      path: '/internal/v1/agent-access',
      fn: 'listOwnedAgentIds',
      args: { chain: 'bsc', owner: '0xowner' },
      direct: () => agentAccess.listOwnedAgentIds('bsc', '0xowner'),
    },
    {
      name: 'resolveAccessSubject（partner 代持）',
      path: '/internal/v1/agent-access',
      fn: 'resolveAccessSubject',
      args: { walletAddress: '0xPartner', kind: 'partner', endUserId: '0xENDUSER' },
      direct: () => agentAccess.resolveAccessSubject('0xPartner', 'partner', '0xENDUSER'),
    },
    {
      name: 'hasSubscriptionAccess（放行）',
      path: '/internal/v1/subscription-access',
      fn: 'hasSubscriptionAccess',
      args: { subscriber: '0xowner', agentId: 7 },
      direct: () => subscriptionAccess.hasSubscriptionAccess('0xowner', 7),
    },
    {
      name: 'hasSubscriptionAccess（拒绝，仍 200 + false）',
      path: '/internal/v1/subscription-access',
      fn: 'hasSubscriptionAccess',
      args: { subscriber: '0xstranger', agentId: 7 },
      direct: () => subscriptionAccess.hasSubscriptionAccess('0xstranger', 7),
    },
    {
      name: 'isFreeAgent（免费）',
      path: '/internal/v1/free-agent',
      fn: 'isFreeAgent',
      args: { agentId: 7, chain: 'bsc' },
      direct: () => freeAgent.isFreeAgent(7, 'bsc'),
    },
    {
      name: 'isFreeAgent（付费，仍 200 + false）',
      path: '/internal/v1/free-agent',
      fn: 'isFreeAgent',
      args: { agentId: 8, chain: 'bsc' },
      direct: () => freeAgent.isFreeAgent(8, 'bsc'),
    },
  ]

  for (const c of cases) {
    it(`${c.name} → 200 且 data 一致`, async () => {
      const direct = await c.direct()
      const res = await call(c.path, c.fn, c.args)
      expect(res.status).toBe(200)
      expect(res.body).toMatchObject({ ok: true, error: null })
      expect(res.body.data).toEqual(direct)
      expect(res.body).toHaveProperty('updatedAt', null)
      expect(typeof res.body.etag).toBe('string')
      expect(res.headers.etag).toBe(res.body.etag)
    })
  }

  it('空过滤结果仍为 200 + []（列表语义，不吞错）', async () => {
    const direct = await agentAccess.filterAccessibleAgents('0xstranger', [{ id: 7 }])
    const res = await call('/internal/v1/agent-access', 'filterAccessibleAgents', {
      subscriber: '0xstranger',
      candidates: [{ id: 7 }],
    })
    expect(res.status).toBe(200)
    expect(res.body.data).toEqual(direct)
    expect(res.body.data).toEqual([])
  })

  it('相同入参重复调用 ETag 稳定，且响应带 no-store（本轮不缓存）', async () => {
    const first = await call('/internal/v1/agent-access', 'listOwnedAgentIds', {
      chain: 'bsc',
      owner: '0xowner',
    })
    const second = await call('/internal/v1/agent-access', 'listOwnedAgentIds', {
      chain: 'bsc',
      owner: '0xowner',
    })
    expect(second.body.etag).toBe(first.body.etag)
    expect(first.headers['cache-control']).toContain('no-store')
  })

  it('本组端点不再出现 403', async () => {
    for (const c of cases) {
      const res = await call(c.path, c.fn, c.args)
      expect(res.status).not.toBe(403)
    }
  })
})

describe('404 Agent 不存在（NOT_FOUND）', () => {
  const calls: Array<{ path: string; fn: string; args: Record<string, unknown> }> = [
    { path: '/internal/v1/agent-access', fn: 'resolveAgentAccess', args: { subscriber: '0xowner', agentId: 99 } },
    { path: '/internal/v1/agent-access', fn: 'canAccessAgent', args: { subscriber: '0xowner', agentId: 99 } },
    { path: '/internal/v1/subscription-access', fn: 'hasSubscriptionAccess', args: { subscriber: '0xowner', agentId: 99 } },
    { path: '/internal/v1/free-agent', fn: 'isFreeAgent', args: { agentId: 99, chain: 'bsc' } },
  ]

  for (const c of calls) {
    it(`${c.fn} → 404 NOT_FOUND`, async () => {
      state.agentExists = false
      const res = await call(c.path, c.fn, c.args)
      expect(res.status).toBe(404)
      expect(res.body).toMatchObject({
        error: {
          code: 'NOT_FOUND',
          requestId: '11111111-1111-4111-8111-111111111111',
          retryable: false,
        },
      })
    })
  }
})

describe('503 下游失败（DEPENDENCY_UNAVAILABLE，禁止 200 + 空）', () => {
  const cases: Array<{ path: string; fn: string; args: Record<string, unknown>; throwFor: string }> = [
    {
      path: '/internal/v1/agent-access',
      fn: 'resolveAgentAccess',
      args: { subscriber: '0xowner', agentId: 7 },
      throwFor: 'resolveAgentAccess',
    },
    {
      path: '/internal/v1/subscription-access',
      fn: 'hasSubscriptionAccess',
      args: { subscriber: '0xowner', agentId: 7 },
      throwFor: 'hasSubscriptionAccess',
    },
    {
      path: '/internal/v1/free-agent',
      fn: 'isFreeAgent',
      args: { agentId: 7, chain: 'bsc' },
      throwFor: 'isFreeAgent',
    },
  ]

  for (const c of cases) {
    it(`${c.fn} 抛错 → 503 DEPENDENCY_UNAVAILABLE`, async () => {
      state.throwFor = c.throwFor
      const res = await call(c.path, c.fn, c.args)
      expect(res.status).toBe(503)
      expect(res.body).toMatchObject({
        error: {
          code: 'DEPENDENCY_UNAVAILABLE',
          requestId: '11111111-1111-4111-8111-111111111111',
          retryable: true,
        },
      })
    })
  }
})

describe('400 入参错误（INVALID_REQUEST）', () => {
  const cases: Array<{ name: string; path: string; fn: string; args: Record<string, unknown> }> = [
    {
      name: '未知 fn',
      path: '/internal/v1/agent-access',
      fn: 'dropAllAgents',
      args: {},
    },
    {
      name: '缺少必填参数',
      path: '/internal/v1/agent-access',
      fn: 'canAccessAgent',
      args: { subscriber: '0xowner' },
    },
    {
      name: 'listOwned 非法 chain',
      path: '/internal/v1/agent-access',
      fn: 'listOwnedAgentIds',
      args: { chain: 'solana', owner: '0xowner' },
    },
    {
      name: 'isFreeAgent 非法 chain（不得漏成 503）',
      path: '/internal/v1/free-agent',
      fn: 'isFreeAgent',
      args: { agentId: 7, chain: 'solana' },
    },
    {
      name: 'isFreeAgent 缺少 chain',
      path: '/internal/v1/free-agent',
      fn: 'isFreeAgent',
      args: { agentId: 7 },
    },
    {
      name: 'candidates 不是数组',
      path: '/internal/v1/agent-access',
      fn: 'filterAccessibleAgents',
      args: { subscriber: '0xowner', candidates: 'oops' },
    },
  ]

  for (const c of cases) {
    it(`${c.name} → 400 INVALID_REQUEST`, async () => {
      const res = await call(c.path, c.fn, c.args)
      expect(res.status).toBe(400)
      expect(res.body).toMatchObject({
        error: {
          code: 'INVALID_REQUEST',
          requestId: '11111111-1111-4111-8111-111111111111',
          retryable: false,
        },
      })
    })
  }
})

describe('只读约束', () => {
  it('全部请求只产生 SELECT，不写表', async () => {
    await call('/internal/v1/agent-access', 'canAccessAgent', { subscriber: '0xowner', agentId: 7 })
    await call('/internal/v1/subscription-access', 'hasSubscriptionAccess', { subscriber: '0xowner', agentId: 7 })
    await call('/internal/v1/free-agent', 'isFreeAgent', { agentId: 7, chain: 'bsc' })
    expect(state.sql.length).toBeGreaterThan(0)
    for (const sql of state.sql) expect(sql.trim()).toMatch(/^SELECT/i)
  })
})

// ---------------------------------------------------------------------------
// P4-1：注册表目标路径 /internal/v1/agents/{owned,access,free}
// body 仍是 { fn, args }（U3 客户端原样发送）；每条路径钉死一个 fn。
// 断言与模块级端点逐字等价：同一入参 → 同样 data / 同样失败码。
// ---------------------------------------------------------------------------
describe('注册表目标路径（P4-1 /internal/v1/agents/*）', () => {
  it('owned → 与模块级 listOwnedAgentIds 结果一致', async () => {
    const viaNew = await call('/internal/v1/agents/owned', 'listOwnedAgentIds', {
      chain: 'bsc',
      owner: '0xowner',
    })
    expect(viaNew.status).toBe(200)
    expect(viaNew.body.data).toEqual([7, 8])

    const viaOld = await call('/internal/v1/agent-access', 'listOwnedAgentIds', {
      chain: 'bsc',
      owner: '0xowner',
    })
    expect(viaNew.body).toEqual(viaOld.body)
  })

  it('access：granted=true / false 都是 200（读语义否定不是 403）', async () => {
    const granted = await call('/internal/v1/agents/access', 'resolveAgentAccess', {
      subscriber: '0xowner',
      agentId: 7,
      chain: 'bsc',
    })
    expect(granted.status).toBe(200)
    expect(granted.body.data).toEqual({ chain: 'bsc', granted: true })

    const denied = await call('/internal/v1/agents/access', 'resolveAgentAccess', {
      subscriber: '0xother',
      agentId: 7,
      chain: 'base',
    })
    expect(denied.status).toBe(200)
    expect(denied.body.data).toEqual({ chain: 'base', granted: false })
  })

  it('free：true / false 都是 200', async () => {
    const free = await call('/internal/v1/agents/free', 'isFreeAgent', { agentId: 7, chain: 'bsc' })
    expect(free.status).toBe(200)
    expect(free.body.data).toBe(true)

    const paid = await call('/internal/v1/agents/free', 'isFreeAgent', { agentId: 9, chain: 'bsc' })
    expect(paid.status).toBe(200)
    expect(paid.body.data).toBe(false)
  })

  it('缺少 X-Internal-Token → 401（三条路径一致）', async () => {
    for (const p of ['owned', 'access', 'free']) {
      const res = await request(app).post(`/internal/v1/agents/${p}`).send({ fn: 'x', args: {} })
      expect(res.status).toBe(401)
      expect(res.body.error.code).toBe('INTERNAL_AUTH_MISSING')
    }
  })

  it('fn 与专用路径不符 → 400 INVALID_REQUEST', async () => {
    const cases = [
      { path: '/internal/v1/agents/owned', fn: 'resolveAgentAccess' },
      { path: '/internal/v1/agents/access', fn: 'isFreeAgent' },
      { path: '/internal/v1/agents/free', fn: 'listOwnedAgentIds' },
    ]
    for (const c of cases) {
      const res = await call(c.path, c.fn, {})
      expect(res.status).toBe(400)
      expect(res.body.error.code).toBe('INVALID_REQUEST')
    }
  })

  it('Agent 不存在 → 404 NOT_FOUND（access / free）', async () => {
    state.agentExists = false
    for (const [path, fn, args] of [
      ['/internal/v1/agents/access', 'resolveAgentAccess', { subscriber: '0xowner', agentId: 404 }],
      ['/internal/v1/agents/free', 'isFreeAgent', { agentId: 404, chain: 'bsc' }],
    ] as const) {
      const res = await call(path, fn, args)
      expect(res.status).toBe(404)
      expect(res.body.error.code).toBe('NOT_FOUND')
    }
  })

  it('下游失败 → 503 DEPENDENCY_UNAVAILABLE（不吞成 200）', async () => {
    state.throwFor = 'resolveAgentAccess'
    const denied = await call('/internal/v1/agents/access', 'resolveAgentAccess', {
      subscriber: '0xowner',
      agentId: 7,
      chain: 'bsc',
    })
    expect(denied.status).toBe(503)
    expect(denied.body.error.code).toBe('DEPENDENCY_UNAVAILABLE')

    state.throwFor = 'isFreeAgent'
    const free = await call('/internal/v1/agents/free', 'isFreeAgent', { agentId: 7, chain: 'bsc' })
    expect(free.status).toBe(503)
    expect(free.body.error.code).toBe('DEPENDENCY_UNAVAILABLE')
  })

  it('专用路径同样只产生 SELECT', async () => {
    state.sql = []
    await call('/internal/v1/agents/owned', 'listOwnedAgentIds', { chain: 'bsc', owner: '0xowner' })
    await call('/internal/v1/agents/access', 'resolveAgentAccess', {
      subscriber: '0xowner',
      agentId: 7,
      chain: 'bsc',
    })
    await call('/internal/v1/agents/free', 'isFreeAgent', { agentId: 7, chain: 'bsc' })
    expect(state.sql.length).toBeGreaterThan(0)
    for (const sql of state.sql) expect(sql.trim()).toMatch(/^SELECT/i)
  })
})
