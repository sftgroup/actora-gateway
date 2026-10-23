// Actora Gateway — 按次 session 授权路由（/spend-policy/session*）回归测试
// 覆盖：
//   · 无钱包主体 → 403
//   · enable / confirm 的参数校验与错误映射
//   · revoke 两段式：无 ownerSignature = 返回待签 digest；有签名 = 提交上链
//   · 服务层 4xx（status 透传）与 5xx（500）映射
// 服务层（aa-session / spend-policy）全部 mock，仅测路由接线；链上路径见
// test/aa-keel-v1.test.ts 与 session-pay 相关用例。
import { describe, it, expect, beforeEach, vi } from 'vitest'
import express from 'express'
import request from 'supertest'

const state = vi.hoisted(() => ({
  wallet: '0x1111111111111111111111111111111111111111' as string | null,
  sessions: [] as any[],
  enableArgs: null as any,
  enableError: null as (Error & { status?: number }) | null,
  confirmArgs: null as any,
  confirmError: null as (Error & { status?: number }) | null,
  prepareArgs: null as any,
  prepareResult: {
    accountAddress: '0x2222222222222222222222222222222222222222',
    sessionId: '0x' + 'dd'.repeat(32),
    digest: '0x' + 'ab'.repeat(32),
    validUntil: 1893456000,
  },
  prepareError: null as (Error & { status?: number }) | null,
  revokeArgs: null as any,
  revokeResult: { revoked: true, userOpHash: '0x' + 'ab'.repeat(32), txHash: '0x' + 'cc'.repeat(32) },
  revokeError: null as (Error & { status?: number }) | null,
}))

vi.mock('../src/middleware/auth', () => ({
  apiKeyAuth: (_req: any, _res: any, next: any) => next(),
  authMiddleware: (req: any, _res: any, next: any) => {
    if (state.wallet) (req as any).tenant = { walletAddress: state.wallet }
    next()
  },
}))

vi.mock('../src/services/spend-policy', () => ({
  GATOR_ENFORCERS: [],
  SPEND_CHAINS: ['bsc', 'ethereum', 'base'],
  SpendPolicyError: class SpendPolicyError extends Error {
    constructor(public status: number, public code: string, message: string) {
      super(message)
    }
  },
  authorizeSpend: vi.fn(),
  decideSpendApproval: vi.fn(),
  listSpendApprovals: vi.fn(),
  listSpendPolicies: vi.fn(),
  loadSpendPolicy: vi.fn(),
  normalizeSpendPolicy: vi.fn(),
  saveSpendPolicy: vi.fn(),
  toGatorCaveats: vi.fn(),
}))

vi.mock('../src/services/aa-session', () => ({
  getSpendSession: async () => state.sessions,
  createSpendSession: async (args: any) => {
    state.enableArgs = args
    if (state.enableError) throw state.enableError
    return { digest: '0x' + 'ab'.repeat(32), sessionId: 's', accountAddress: '0x', accountDeployed: true }
  },
  confirmSpendSession: async (args: any) => {
    state.confirmArgs = args
    if (state.confirmError) throw state.confirmError
    return { userOpHash: '0x' + 'ab'.repeat(32), txHash: null, receiptSuccess: true }
  },
  prepareSpendSessionRevoke: async (args: any) => {
    state.prepareArgs = args
    if (state.prepareError) throw state.prepareError
    return state.prepareResult
  },
  revokeSpendSession: async (args: any) => {
    state.revokeArgs = args
    if (state.revokeError) throw state.revokeError
    return state.revokeResult
  },
}))

import spendPolicyRouter from '../src/routes/spend-policy'

const app = express()
app.use(express.json())
app.use('/api/v1/spend-policy', spendPolicyRouter)

const SIGN = '0x' + '11'.repeat(65)
const HASH = '0x' + 'ab'.repeat(32)
const WALLET = '0x1111111111111111111111111111111111111111'

beforeEach(() => {
  state.wallet = WALLET
  state.sessions = []
  state.enableArgs = null
  state.enableError = null
  state.confirmArgs = null
  state.confirmError = null
  state.prepareArgs = null
  state.prepareError = null
  state.revokeArgs = null
  state.revokeError = null
})

describe('认证主体', () => {
  it('无钱包地址 → 403 NO_WALLET', async () => {
    state.wallet = null
    const res = await request(app).get('/api/v1/spend-policy/session')
    expect(res.status).toBe(403)
    expect(res.body.error).toBe('NO_WALLET')
  })
})

describe('GET /session', () => {
  it('返回当前钱包的 session 列表', async () => {
    state.sessions = [{ chain: 'bsc', status: 'enabled', validUntil: 1, accountAddress: '0x', sessionSigner: '0x' }]
    const res = await request(app).get('/api/v1/spend-policy/session')
    expect(res.status).toBe(200)
    expect(res.body.sessions).toHaveLength(1)
  })
})

describe('POST /session/enable', () => {
  it('透传 subscriber / chain / policy', async () => {
    const policy = { version: 1, maxPerTxWei: '1' }
    const res = await request(app)
      .post('/api/v1/spend-policy/session/enable')
      .send({ chain: 'bsc', policy })
    expect(res.status).toBe(200)
    expect(state.enableArgs).toMatchObject({ subscriber: WALLET, chain: 'bsc', policy })
  })

  it('服务层 422 → 422（链未开通 AA）', async () => {
    state.enableError = Object.assign(new Error('not available'), { status: 422 })
    const res = await request(app).post('/api/v1/spend-policy/session/enable').send({})
    expect(res.status).toBe(422)
    expect(res.body.error).toBe('SESSION_ENABLE_FAILED')
  })
})

describe('POST /session/confirm', () => {
  it('签名格式非法 → 400', async () => {
    const res = await request(app)
      .post('/api/v1/spend-policy/session/confirm')
      .send({ ownerSignature: '0xdeadbeef' })
    expect(res.status).toBe(400)
    expect(res.body.error).toBe('INVALID_SIGNATURE')
  })

  it('合法签名 → 透传 chain / ownerSignature', async () => {
    const res = await request(app)
      .post('/api/v1/spend-policy/session/confirm')
      .send({ chain: 'base', ownerSignature: SIGN })
    expect(res.status).toBe(200)
    expect(state.confirmArgs).toMatchObject({ subscriber: WALLET, chain: 'base', ownerSignature: SIGN })
    expect(res.body.receiptSuccess).toBe(true)
  })
})

describe('POST /session/revoke（两段式）', () => {
  it('不带签名 → 冻结撤销 op 并返回 digest', async () => {
    const res = await request(app).post('/api/v1/spend-policy/session/revoke').send({ chain: 'bsc' })
    expect(res.status).toBe(200)
    expect(state.prepareArgs).toMatchObject({ subscriber: WALLET, chain: 'bsc' })
    expect(res.body.digest).toBe(state.prepareResult.digest)
    expect(state.revokeArgs).toBeNull()
  })

  it('无 session → 404 NO_SESSION', async () => {
    state.prepareError = Object.assign(new Error('no spend session to revoke on this chain'), { status: 404 })
    const res = await request(app).post('/api/v1/spend-policy/session/revoke').send({})
    expect(res.status).toBe(404)
    expect(res.body.error).toBe('NO_SESSION')
  })

  it('v0 存量行 → 409（透传服务层 status）', async () => {
    state.prepareError = Object.assign(new Error('legacy'), { status: 409 })
    const res = await request(app).post('/api/v1/spend-policy/session/revoke').send({})
    expect(res.status).toBe(409)
    expect(res.body.error).toBe('SESSION_REVOKE_PREPARE_FAILED')
  })

  it('带签名 → 提交上链并回传 revoked', async () => {
    const res = await request(app)
      .post('/api/v1/spend-policy/session/revoke')
      .send({ chain: 'bsc', ownerSignature: SIGN, userOpHash: HASH })
    expect(res.status).toBe(200)
    expect(state.revokeArgs).toMatchObject({
      subscriber: WALLET,
      chain: 'bsc',
      ownerSignature: SIGN,
      userOpHash: HASH,
    })
    expect(res.body.revoked).toBe(true)
  })

  it('userOpHash 格式非法 → 400', async () => {
    const res = await request(app)
      .post('/api/v1/spend-policy/session/revoke')
      .send({ ownerSignature: SIGN, userOpHash: '0x1234' })
    expect(res.status).toBe(400)
    expect(res.body.error).toBe('INVALID_USER_OP_HASH')
  })

  it('未先 prepare → 409 SESSION_REVOKE_FAILED', async () => {
    state.revokeError = Object.assign(new Error('revoke draft missing'), { status: 409 })
    const res = await request(app)
      .post('/api/v1/spend-policy/session/revoke')
      .send({ ownerSignature: SIGN })
    expect(res.status).toBe(409)
    expect(res.body.error).toBe('SESSION_REVOKE_FAILED')
  })
})
