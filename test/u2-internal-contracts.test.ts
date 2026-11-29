// ---------------------------------------------------------------------------
// Actora Gateway — U2 迁移一致性：/internal/v1/receipts + /internal/v1/reputation
// ---------------------------------------------------------------------------
// P4-2：两条 G5 内部契约随 U2（G3+G5）拆进程迁入 actora-u2，U0 壳改为透明代理。
// 本测试把两个 router 以 U2 组合根的挂载方式（各自 internalGuard、同进程共挂载）
// 装进同一个 app，验证迁移后「行为与错误码不变」——≥1 例/前缀：
//   · 鉴权：缺少 X-Internal-Token → 401 INTERNAL_AUTH_MISSING；
//   · receipts：带令牌签发 → 200，缺 executionId → 400 INVALID_REQUEST；
//   · reputation：带令牌读取 → 200，非法 chain → 400 INVALID_REQUEST。
// 与 internal-receipts.test.ts / internal-reputation.test.ts 的单路由覆盖互补，
// 本文件聚焦「U2 共挂载」形态下两条前缀互不干扰、错误码口径不变。
// ---------------------------------------------------------------------------

import { beforeEach, describe, expect, it, vi } from 'vitest'
import express from 'express'
import request from 'supertest'

type FailReason = 'not_deployed' | 'timeout' | 'rpc_error'

const state = vi.hoisted(() => ({
  // receipts
  receiptsById: new Map<string, { receiptId: string; chain: string; agentId: number; subject: string }>(),
  issuedCount: 0,
  // reputation
  fail: null as { reason: string; message: string } | null,
  oracle: { weight: 0n, settledCount: 0n },
}))

vi.mock('../src/config', () => ({
  config: {
    internalApiToken: 'test-internal-token',
    orchestrateToken: 'orch-token',
    conversationServiceToken: 'conv-token',
  },
}))

// —— receipts 服务（仅用到签发/回查/列表/补签的返回形态）——
vi.mock('../src/services/receipts', () => {
  function makeReceipt(input: Record<string, any>) {
    state.issuedCount += 1
    const receiptId = `00000000-0000-4000-8000-${String(state.issuedCount).padStart(12, '0')}`
    return {
      receiptId,
      chain: input.chain,
      agentId: input.agentId,
      subject: String(input.subject ?? '').toLowerCase(),
    }
  }
  return {
    issueReceipt: async (input: Record<string, any>) => {
      const receipt = makeReceipt(input)
      state.receiptsById.set(receipt.receiptId, receipt)
      return receipt
    },
    issueX402CallReceipt: async (input: Record<string, any>) => makeReceipt(input),
    getReceipt: async (receiptId: string) => state.receiptsById.get(receiptId) ?? null,
    listReceipts: async () => [...state.receiptsById.values()],
    signStoredReceipt: async () => ({ issuer: '0x00000000000000000000000000000000000000aa', signature: '0xdeadbeef' }),
    // rail 缺省反查：本测试不涉及来源分类，固定 none。
    resolveReceiptRail: async () => 'none',
  }
})

// —— reputation：链配置归一 + 严格读链（失败经 ReputationReadError 映射错误码）——
vi.mock('../src/services/chain-config', () => ({
  normalizeChain: (input: unknown) => {
    const raw = String(input ?? '').trim().toLowerCase()
    if (!raw) return null
    const known = ['sepolia', 'bsc', 'ethereum', 'base']
    return known.includes(raw) ? raw : null
  },
}))

vi.mock('../src/services/reputation-chain', () => {
  class ReputationReadError extends Error {
    constructor(
      readonly reason: FailReason,
      message: string,
    ) {
      super(message)
      this.name = 'ReputationReadError'
    }
  }
  function gate(): void {
    if (state.fail) throw new ReputationReadError(state.fail.reason as FailReason, state.fail.message)
  }
  return {
    ReputationReadError,
    readOracleReputationStrict: async () => {
      gate()
      return state.oracle
    },
    // P6-2 G-6：宽松读取（失败归一 null）。
    readOracleReputation: async () => null,
    readCanonicalClientsStrict: async () => {
      gate()
      return []
    },
    readCanonicalSummaryStrict: async () => {
      gate()
      return null
    },
  }
})

import receiptsRouter from '../src/routes/internal-receipts'
import reputationRouter from '../src/routes/internal-reputation'

// U2 组合根共挂载形态：两条前缀各自带 internalGuard，同一 express 进程内并存。
const app = express()
app.use(express.json())
app.use('/internal/v1/receipts', receiptsRouter)
app.use('/internal/v1/reputation', reputationRouter)

const TOKEN = 'test-internal-token'

const validIssueBody = {
  executionId: 'exec-u2-1',
  chain: 'bsc',
  agentId: 7,
  subject: '0xAbC0000000000000000000000000000000000001',
}

beforeEach(() => {
  state.receiptsById.clear()
  state.issuedCount = 0
  state.fail = null
  state.oracle = { weight: 0n, settledCount: 0n }
})

describe('U2 迁移一致性 — /internal/v1/receipts', () => {
  it('缺少 X-Internal-Token → 401 INTERNAL_AUTH_MISSING', async () => {
    const res = await request(app).post('/internal/v1/receipts/issue').send(validIssueBody)
    expect(res.status).toBe(401)
    expect(res.body.error.code).toBe('INTERNAL_AUTH_MISSING')
  })

  it('带令牌签发 200 且可按 receiptId 回查；缺 executionId → 400 INVALID_REQUEST', async () => {
    const issued = await request(app)
      .post('/internal/v1/receipts/issue')
      .set('X-Internal-Token', TOKEN)
      .send(validIssueBody)
    expect(issued.status).toBe(200)
    const receiptId = issued.body.receipt.receiptId

    const got = await request(app)
      .get(`/internal/v1/receipts/${receiptId}`)
      .set('X-Internal-Token', TOKEN)
    expect(got.status).toBe(200)
    expect(got.body.receipt.receiptId).toBe(receiptId)

    const bad = await request(app)
      .post('/internal/v1/receipts/issue')
      .set('X-Internal-Token', TOKEN)
      .send({ ...validIssueBody, executionId: '' })
    expect(bad.status).toBe(400)
    expect(bad.body.error.code).toBe('INVALID_REQUEST')
  })
})

describe('U2 迁移一致性 — /internal/v1/reputation', () => {
  it('缺少 X-Internal-Token → 401 INTERNAL_AUTH_MISSING', async () => {
    const res = await request(app).get('/internal/v1/reputation/oracle?chain=bsc&agentId=7')
    expect(res.status).toBe(401)
    expect(res.body.error.code).toBe('INTERNAL_AUTH_MISSING')
  })

  it('带令牌读取 200；非法 chain → 400 INVALID_REQUEST', async () => {
    state.oracle = { weight: 42n, settledCount: 3n }
    const ok = await request(app)
      .get('/internal/v1/reputation/oracle?chain=bsc&agentId=7')
      .set('X-Internal-Token', TOKEN)
    expect(ok.status).toBe(200)
    expect(ok.body).toEqual({ chain: 'bsc', agentId: 7, weight: '42', settledCount: '3' })

    const bad = await request(app)
      .get('/internal/v1/reputation/oracle?chain=unknown-chain&agentId=7')
      .set('X-Internal-Token', TOKEN)
    expect(bad.status).toBe(400)
    expect(bad.body.error.code).toBe('INVALID_REQUEST')
  })
})
