// Actora Gateway — /agent/runs 按次付费门禁范围单元测试。
// 口径：按次付费只对「未订阅的 agent 会话」生效（hasAgentId && !hasInline && 无订阅）。
// 纯 inline 请求与已订阅/自有 agent 会话绝不收费、绝不 402。
// 未订阅时由 canAccessAgentOrPay 用 session key 凭证完成支付（预充值余额已下线）。
import { describe, it, expect, beforeEach, vi } from 'vitest'
import express from 'express'
import request from 'supertest'

const state = vi.hoisted(() => ({
  config: { masterEncryptionKey: 'test-key' },
  canAccess: true,
  payCalls: 0,
  payResult: { allowed: false, mode: 'denied', amountWei: '0' } as Record<string, unknown>,
  consumeCalls: 0,
  consumeRefId: undefined as string | undefined,
  consumeThrow: false,
}))

vi.mock('../src/config', () => ({ config: state.config }))
vi.mock('../src/lib/db', () => ({ getPool: () => ({ query: async () => ({ rows: [] }) }) }))
vi.mock('../src/lib/crypto', () => ({ decryptApiKey: (k: string) => k }))

vi.mock('../src/shared/access-subject', () => ({
  resolveAccessSubject: (wallet: string, _kind?: string, endUserId?: string) =>
    endUserId && /^0x[0-9a-fA-F]{40}$/.test(endUserId) ? endUserId.toLowerCase() : wallet || 'unknown',
}))
vi.mock('../src/services/conversation-proxy', () => ({
  getConversationProxy: () => ({
    streamRun: async () => ({ ok: true, status: 200, body: null }),
  }),
}))
vi.mock('../src/services/sse-usage', () => ({
  pipeSSEWithUsage: async (_upstream: unknown, res: any) => { res.end(); return {} },
}))
vi.mock('../src/middleware/rate-limiter', () => ({
  updateQuota: async () => {},
  // 配额判定回落 DB 聚合（本测试不关心配额，tenant 无 quota 字段 → 不拦截）
  getRedis: () => null,
  quotaMonthKey: (id: string) => `quota:month:${id}`,
}))
vi.mock('../src/services/usage', () => ({ recordUsage: () => {} }))
vi.mock('../src/services/chain-data-reader', () => ({ log: { error: vi.fn(), warn: vi.fn(), info: vi.fn() } }))

import agentRunsRouter from '../src/routes/agent-runs'
import { bindAgentAccessPort, bindAgentAuthorizationPort, bindAgentPayGatePort, bindEntitlementPort, bindFreeQuotaPort, bindReceiptsPort } from '../src/shared/contracts'
import { freeQuotaPort } from '../src/services/free-quota'
import { receiptsPort } from '../src/services/receipts'

const app = express()
app.use(express.json())
// Mock auth: inject a partner tenant context (wallet + kind) like the real guard.
app.use('/api/v1/agent', (req, _res, next) => {
  ;(req as any).tenant = state.tenant
  next()
}, agentRunsRouter)

const DEFAULT_TENANT = {
  id: 't-1',
  walletAddress: '0x1111111111111111111111111111111111111111',
  kind: 'partner',
}

beforeEach(() => {
  state.canAccess = true
  state.payCalls = 0
  state.payResult = { allowed: false, mode: 'denied', amountWei: '0' }
  state.consumeCalls = 0
  state.consumeRefId = undefined
  state.consumeThrow = false
  state.tenant = { ...DEFAULT_TENANT }
  bindAgentPayGatePort({
    canAccessOrPay: async () => {
      state.payCalls += 1
      return state.payResult as any
    },
  })
  // 路由层只断言端口契约：consume 以 runId 作 refId 且被 await（失败 fail-closed 由下方用例覆盖）。
  bindEntitlementPort({
    hasActive: async () => false,
    consume: async (_subject: string, _agentId: number, _chain?: string, refId?: string) => {
      state.consumeCalls += 1
      state.consumeRefId = refId
      if (state.consumeThrow) throw new Error('entitlement db down')
      return true
    },
  })
  bindFreeQuotaPort(freeQuotaPort)
  // 原先未 mock receipts：绑真实 provider 对象，行为与切源前一致（db 仍 mock）。
  bindReceiptsPort(receiptsPort)
  // 路由层只断言端口契约：authorize 入参与状态码映射（内部付费推导由
  // test/agent-authorization.test.ts 覆盖），此处用假端口回放 payResult。
  bindAgentAuthorizationPort({
    authorize: async () => {
      if (state.canAccess) return { allowed: true, chain: 'bsc' }
      state.payCalls += 1
      const pay = state.payResult as any
      if (pay.allowed) return { allowed: true, chain: 'bsc' }
      return {
        allowed: false,
        chain: 'bsc',
        status: pay.status,
        code: pay.spendCode ?? 'AGENT_ACCESS_DENIED',
        reason: pay.reason,
        payment: pay.payment,
      }
    },
  })
  bindAgentAccessPort({
    resolve: async () => ({ chain: 'bsc', granted: state.canAccess }),
    canAccess: async () => state.canAccess,
    filterAccessible: async (_s: string, cands: unknown[]) => cands as any,
  })
})

describe('POST /api/v1/agent/runs — 按次付费门禁范围', () => {
  it('纯 inline（无 agentId）不触发付费判定', async () => {
    const res = await request(app)
      .post('/api/v1/agent/runs')
      .send({ message: 'hi', prompt: 'You are a helper', skills: [] })
    expect(res.status).toBe(200)
    expect(state.payCalls).toBe(0)
  })

  it('已订阅 agent → 直接放行，不触发付费判定', async () => {
    state.canAccess = true
    const res = await request(app)
      .post('/api/v1/agent/runs')
      .send({ message: 'hi', agentId: 1 })
    expect(res.status).toBe(200)
    expect(state.payCalls).toBe(0)
  })

  it('未订阅 + 无 session 授权 → 402（带 payment 要求）', async () => {
    state.canAccess = false
    state.payResult = {
      allowed: false,
      mode: 'denied',
      amountWei: '0',
      insufficient: true,
      status: 402,
      payment: { payTo: '0xpayee', priceWei: '1000' },
      reason: '未授权：请先创建受花费策略约束的 session key',
      spendCode: 'NO_SESSION_AUTH',
    }
    const res = await request(app)
      .post('/api/v1/agent/runs')
      .send({ message: 'hi', agentId: 1 })
    expect(res.status).toBe(402)
    expect(res.body.code).toBe('NO_SESSION_AUTH')
    expect(res.body.payment).toEqual({ payTo: '0xpayee', priceWei: '1000' })
    expect(state.payCalls).toBe(1)
  })

  it('未订阅 + session key 签付成功 → 放行', async () => {
    state.canAccess = false
    state.payResult = {
      allowed: true,
      mode: 'pay-per-call',
      amountWei: '1000',
      credential: { txHash: '0xtx', userOpHash: '0xuserop' },
    }
    const res = await request(app)
      .post('/api/v1/agent/runs')
      .send({ message: 'hi', agentId: 1 })
    expect(res.status).toBe(200)
    expect(state.payCalls).toBe(1)
  })

  it('通过判权后以 runId 作 refId await 扣减调用权', async () => {
    state.canAccess = true
    const res = await request(app)
      .post('/api/v1/agent/runs')
      .send({ message: 'hi', agentId: 1 })
    expect(res.status).toBe(200)
    expect(state.consumeCalls).toBe(1)
    expect(state.consumeRefId).toEqual(expect.any(String))
  })

  it('调用权扣减失败 → 503 fail-closed（不吞错放行）', async () => {
    state.canAccess = true
    state.consumeThrow = true
    const res = await request(app)
      .post('/api/v1/agent/runs')
      .send({ message: 'hi', agentId: 1 })
    expect(res.status).toBe(503)
    expect(res.body.code).toBe('DEPENDENCY_UNAVAILABLE')
  })

  it('未订阅 + 无可用付费 rail → 403', async () => {
    state.canAccess = false
    state.payResult = { allowed: false, mode: 'denied', amountWei: '0', reason: 'unknown subscriber' }
    const res = await request(app)
      .post('/api/v1/agent/runs')
      .send({ message: 'hi', agentId: 1 })
    expect(res.status).toBe(403)
    expect(res.body.code).toBe('AGENT_ACCESS_DENIED')
  })
})

describe('POST /api/v1/agent/runs — 平台自营 Agent（负 ID）纳入套餐', () => {
  it('付费套餐租户调用负 ID Agent 时跳过逐 Agent 判权与付费', async () => {
    state.canAccess = false
    state.tenant = { ...DEFAULT_TENANT, planId: 'pro', planSlug: 'pro' }
    const res = await request(app)
      .post('/api/v1/agent/runs')
      .send({ message: 'hi', agentId: -2 })
    expect(res.status).toBe(200)
    expect(state.payCalls).toBe(0)
  })

  it('Free 套餐租户调用负 ID Agent 仍走判权（不享受套餐放行）', async () => {
    state.canAccess = false
    state.tenant = { ...DEFAULT_TENANT, planId: 'free', planSlug: 'free' }
    state.payResult = { allowed: false, mode: 'denied', amountWei: '0', reason: 'no access' }
    const res = await request(app)
      .post('/api/v1/agent/runs')
      .send({ message: 'hi', agentId: -2 })
    expect(res.status).toBe(403)
    expect(state.payCalls).toBe(1)
  })
})
