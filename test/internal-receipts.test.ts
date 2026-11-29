// ---------------------------------------------------------------------------
// Actora Gateway — /internal/v1/receipts（G5 内部契约）测试
// ---------------------------------------------------------------------------
// 覆盖验收点：
//   · 同一 executionId 重复触发只产生一张回执（幂等键 exec:<executionId>）；
//   · 签发失败映射 503 RECEIPT_ISSUE_FAILED；
//   · 回查 / 列表 / 补签 / x402 契约；缺少或错误内部令牌 → 401。
// ---------------------------------------------------------------------------

import { beforeEach, describe, expect, it, vi } from 'vitest'
import express from 'express'
import request from 'supertest'

interface FakeReceipt {
  receiptId: string
  chain: string
  agentId: number
  kind: string
  subject: string
  rail: string
  status: string
  [key: string]: unknown
}

const state = vi.hoisted(() => ({
  byId: new Map<string, FakeReceipt>(),
  byIdempotency: new Map<string, FakeReceipt>(),
  issueNull: false,
  signResult: { issuer: '0x00000000000000000000000000000000000000aa', signature: '0xdeadbeef' },
  issuedCount: 0,
}))

vi.mock('../src/config', () => ({
  config: {
    internalApiToken: 'test-internal-token',
    orchestrateToken: 'orch-token',
    conversationServiceToken: 'conv-token',
  },
}))

vi.mock('../src/services/receipts', () => {
  function makeReceipt(input: Record<string, any>): FakeReceipt {
    state.issuedCount += 1
    const receiptId = `00000000-0000-4000-8000-${String(state.issuedCount).padStart(12, '0')}`
    return {
      receiptId,
      chain: input.chain,
      agentId: input.agentId,
      kind: input.kind ?? 'run',
      subject: String(input.subject ?? '').toLowerCase(),
      rail: input.rail ?? 'none',
      status: input.status ?? 'ok',
      amountWei: String(input.amountWei ?? '0'),
      meta: input.meta ?? {},
    }
  }

  return {
    issueReceipt: async (input: Record<string, any>) => {
      if (state.issueNull) return null
      const key = String(input.idempotencyKey ?? '')
      if (key && state.byIdempotency.has(key)) return state.byIdempotency.get(key)
      const receipt = makeReceipt(input)
      if (key) state.byIdempotency.set(key, receipt)
      state.byId.set(receipt.receiptId, receipt)
      return receipt
    },
    issueX402CallReceipt: async (input: Record<string, any>) => {
      if (!input.txHash) return null
      const key = `x402:${input.chain}:${input.txHash}`
      if (state.byIdempotency.has(key)) return state.byIdempotency.get(key)
      const receipt = makeReceipt({ ...input, subject: input.payer, rail: 'per_call' })
      state.byIdempotency.set(key, receipt)
      state.byId.set(receipt.receiptId, receipt)
      return receipt
    },
    getReceipt: async (receiptId: string) => state.byId.get(receiptId) ?? null,
    listReceipts: async () => [...state.byId.values()],
    signStoredReceipt: async () => state.signResult,
    // rail 缺省反查：本测试不涉及来源分类，固定 none。
    resolveReceiptRail: async () => 'none',
  }
})

import router from '../src/routes/internal-receipts'
import { getInternalEndpoint } from '../src/shared/contracts/internal-endpoints'

const app = express()
app.use(express.json())
app.use('/internal/v1/receipts', router)

const TOKEN = 'test-internal-token'

function withToken(req: request.Test): request.Test {
  return req.set('X-Internal-Token', TOKEN)
}

const validIssueBody = {
  executionId: 'exec-1',
  chain: 'bsc',
  agentId: 7,
  subject: '0xAbC0000000000000000000000000000000000001',
}

beforeEach(() => {
  state.byId.clear()
  state.byIdempotency.clear()
  state.issueNull = false
  state.issuedCount = 0
  state.signResult = { issuer: '0x00000000000000000000000000000000000000aa', signature: '0xdeadbeef' }
})

describe('internal receipts — 契约登记', () => {
  it('receipts/issue 与 receipts/x402 登记为派生幂等 (derived)', () => {
    expect(getInternalEndpoint('receiptsIssue').idempotency).toBe('derived')
    expect(getInternalEndpoint('trustX402Receipt').idempotency).toBe('derived')
  })
})

describe('internal receipts — 鉴权', () => {
  it('缺少 X-Internal-Token → 401 INTERNAL_AUTH_MISSING', async () => {
    const res = await request(app).post('/internal/v1/receipts/issue').send(validIssueBody)
    expect(res.status).toBe(401)
    expect(res.body.error.code).toBe('INTERNAL_AUTH_MISSING')
    expect(res.body.error.requestId).toBeTruthy()
  })

  it('令牌错误 → 401 INTERNAL_AUTH_INVALID', async () => {
    const res = await request(app)
      .post('/internal/v1/receipts/issue')
      .set('X-Internal-Token', 'wrong')
      .send(validIssueBody)
    expect(res.status).toBe(401)
    expect(res.body.error.code).toBe('INTERNAL_AUTH_INVALID')
  })
})

describe('internal receipts — 签发幂等', () => {
  it('同一 executionId 重复触发只产生一张回执', async () => {
    const first = await withToken(
      request(app).post('/internal/v1/receipts/issue').send(validIssueBody),
    )
    expect(first.status).toBe(200)
    expect(first.body.executionId).toBe('exec-1')
    expect(first.body.receipt.receiptId).toBeTruthy()

    const second = await withToken(
      request(app).post('/internal/v1/receipts/issue').send(validIssueBody),
    )
    expect(second.status).toBe(200)
    expect(second.body.receipt.receiptId).toBe(first.body.receipt.receiptId)
    expect(state.issuedCount).toBe(1)
  })

  it('缺少 executionId → 400 INVALID_REQUEST', async () => {
    const res = await withToken(
      request(app)
        .post('/internal/v1/receipts/issue')
        .send({ ...validIssueBody, executionId: '' }),
    )
    expect(res.status).toBe(400)
    expect(res.body.error.code).toBe('INVALID_REQUEST')
  })

  it('签发失败（服务返回 null）→ 503 RECEIPT_ISSUE_FAILED', async () => {
    state.issueNull = true
    const res = await withToken(
      request(app).post('/internal/v1/receipts/issue').send(validIssueBody),
    )
    expect(res.status).toBe(503)
    expect(res.body.error.code).toBe('RECEIPT_ISSUE_FAILED')
    expect(res.body.error.retryable).toBe(true)
  })
})

describe('internal receipts — 回查与补签', () => {
  it('签发后可按 receiptId 回查', async () => {
    const issued = await withToken(
      request(app).post('/internal/v1/receipts/issue').send(validIssueBody),
    )
    const receiptId = issued.body.receipt.receiptId
    const res = await withToken(request(app).get(`/internal/v1/receipts/${receiptId}`))
    expect(res.status).toBe(200)
    expect(res.body.receipt.receiptId).toBe(receiptId)
  })

  it('回执不存在 → 404 RECEIPT_NOT_FOUND', async () => {
    const res = await withToken(request(app).get('/internal/v1/receipts/missing'))
    expect(res.status).toBe(404)
    expect(res.body.error.code).toBe('RECEIPT_NOT_FOUND')
  })

  it('列表缺少过滤条件 → 400；带 subject 可查', async () => {
    const bad = await withToken(request(app).get('/internal/v1/receipts'))
    expect(bad.status).toBe(400)

    await withToken(request(app).post('/internal/v1/receipts/issue').send(validIssueBody))
    const ok = await withToken(request(app).get('/internal/v1/receipts?subject=0xabc'))
    expect(ok.status).toBe(200)
    expect(ok.body.receipts).toHaveLength(1)
  })

  it('补签返回 issuer / signature', async () => {
    const issued = await withToken(
      request(app).post('/internal/v1/receipts/issue').send(validIssueBody),
    )
    const receiptId = issued.body.receipt.receiptId
    const res = await withToken(
      request(app).post(`/internal/v1/receipts/${receiptId}/sign`).send({}),
    )
    expect(res.status).toBe(200)
    expect(res.body.issuer).toBe(state.signResult.issuer)
    expect(res.body.signature).toBe(state.signResult.signature)
  })

  it('私钥未配置（空签名）→ 503 RECEIPT_SIGNING_UNAVAILABLE', async () => {
    state.signResult = { issuer: '', signature: '' }
    const issued = await withToken(
      request(app).post('/internal/v1/receipts/issue').send(validIssueBody),
    )
    const res = await withToken(
      request(app)
        .post(`/internal/v1/receipts/${issued.body.receipt.receiptId}/sign`)
        .send({}),
    )
    expect(res.status).toBe(503)
    expect(res.body.error.code).toBe('RECEIPT_SIGNING_UNAVAILABLE')
  })
})

describe('internal receipts — x402 契约', () => {
  const x402Body = {
    chain: 'bsc',
    agentId: 7,
    payer: '0xpayer',
    amountWei: '1000000000000000',
    payTo: '0xpayto',
    txHash: '0xtx1',
  }

  it('同一 txHash 重复触发只产生一张回执', async () => {
    const first = await withToken(
      request(app).post('/internal/v1/receipts/x402').send(x402Body),
    )
    expect(first.status).toBe(200)
    const second = await withToken(
      request(app).post('/internal/v1/receipts/x402').send(x402Body),
    )
    expect(second.body.receipt.receiptId).toBe(first.body.receipt.receiptId)
    expect(state.issuedCount).toBe(1)
  })

  it('缺少 payer / txHash → 400', async () => {
    const res = await withToken(
      request(app).post('/internal/v1/receipts/x402').send({ ...x402Body, txHash: '' }),
    )
    expect(res.status).toBe(400)
    expect(res.body.error.code).toBe('INVALID_REQUEST')
  })
})
