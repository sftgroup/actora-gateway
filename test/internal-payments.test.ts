// ---------------------------------------------------------------------------
// Actora Gateway — /internal/v1 G4 支付与计费契约测试（第一轮：HTTP 化）
// ---------------------------------------------------------------------------
// 覆盖验收点：
//   · 缺少 / 错误内部令牌 → 401；
//   · quote → challenge → settle 的线上形状（bigint → 十进制字符串）；
//   · 写端点幂等：同键同体重放（X-Idempotent-Replay）、同键异体 409、
//     重复请求不重复扣款 / 结算；
//   · settle / keel-authorize 慢调用超时 → 504 INTERNAL_TIMEOUT（retryable）；
//   · 额度不足 / 权益缺失返回明确业务码（不吞成空结果）。
// ---------------------------------------------------------------------------
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import express from 'express'
import request from 'supertest'

// 审计中间件逐请求输出 JSON；测试里静音，避免污染报告。
const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined)
afterAll(() => logSpy.mockRestore())

const state = vi.hoisted(() => ({
  quoteResult: { ok: true, quote: {} } as any,
  settleResult: { ok: true, payer: '0xpayer', amount: 1000n, refId: 'x402:0xabc' } as any,
  settleImpl: null as null | ((txHash: string, quote: unknown) => Promise<any>),
  keelImpl: null as null | ((req: unknown, quote: unknown, url: string) => Promise<any>),
  settleCalls: 0,
  keelCalls: 0,
  billCalls: 0,
  consumed: 7,
  exceeded: null as null | { limitType: string; limit: number; used: number },
  payments: [] as unknown[],
  logImpl: null as null | ((taskId: number) => Promise<unknown[]>),
  payerResult: { payer: '0xpayer', allowed: true } as any,
  payerImpl: null as null | ((client: string, agentId: number, refId: string) => Promise<any>),
  settlementResult: null as any,
  bindResult: { ok: true } as any,
  bindImpl: null as null | ((input: unknown) => Promise<any>),
  bindCalls: 0,
  redis: null as null | {
    status: string
    set: (...args: unknown[]) => Promise<unknown>
    get: (key: string) => Promise<string | null>
    del: (key: string) => Promise<number>
  },
}))

vi.mock('../src/config', () => ({
  config: {
    internalApiToken: 'test-internal-token',
    orchestrateToken: 'orch-token',
    conversationServiceToken: 'conv-token',
    internalX402SettleTimeoutMs: 50,
    internalKeelAuthorizeTimeoutMs: 50,
    internalIdemAllowMemory: true,
  },
}))

vi.mock('../src/middleware/rate-limiter', () => ({
  getRedis: () => state.redis,
}))

vi.mock('../src/services/agent-x402', () => ({
  quoteAgentX402: async () => state.quoteResult,
  agentX402Challenge: (quote: { amount: bigint; chainId: number }, url: string) => ({
    x402Version: 2,
    resource: { url },
    accepts: [
      {
        scheme: 'exact',
        network: `eip155:${quote.chainId}`,
        amount: quote.amount.toString(),
      },
    ],
  }),
  paymentTxFromHeaders: (headers: Record<string, string>) => headers['x-payment'] ?? null,
  settleAgentX402: async (txHash: string, quote: unknown) => {
    state.settleCalls += 1
    if (state.settleImpl) return state.settleImpl(txHash, quote)
    return state.settleResult
  },
}))

vi.mock('../src/services/agent-access-pay', () => ({
  canAccessAgentOrPay: async (subscriber: string, agentId: number) => ({
    allowed: false,
    mode: 'denied',
    amountWei: '0',
    insufficient: true,
    spendCode: subscriber === '0xknown' ? 'SUBSCRIPTION_REQUIRED' : 'PAYOUT_NOT_CONFIGURED',
    agentId,
  }),
}))

vi.mock('../src/services/keel-x402', () => ({
  keelGateSupports: (quote: { chainId: number }) => quote.chainId === 8453,
  keelX402Accepts: (amount: string, ctx?: { payTo?: string; includeSolana?: boolean }) => [
    { network: 'eip155:8453', amount, payTo: ctx?.payTo, includeSolana: ctx?.includeSolana },
  ],
  authorizeKeelAgentCall: async (req: unknown, quote: unknown, url: string) => {
    state.keelCalls += 1
    if (state.keelImpl) return state.keelImpl(req, quote, url)
    return { action: 'challenge' }
  },
}))

vi.mock('../src/services/tenant-quota', () => ({
  checkTenantQuota: async () => state.exceeded,
  readQuotaUsage: async () => ({ daily: 1, monthly: 2 }),
  readTenantUsage: async () => ({ daily: 3, monthly: 4 }),
  readTenantQuotaLimits: async () => ({ quotaDaily: 100, quotaMonthly: 3000 }),
}))

vi.mock('../src/services/token-credits', () => ({
  billPlatformTokens: async () => {
    state.billCalls += 1
  },
  consumeTokenOverflow: async () => state.consumed,
  resolveMonthlyLimit: async () => 123456,
}))

// P6-2a G-2~G-5：新增 4 条端口（只 mock 本 router 用到的端口对象）。
vi.mock('../src/services/a2a-pay-log', () => ({
  a2aPaymentLogPort: {
    loadPayments: async (taskId: number) =>
      state.logImpl ? state.logImpl(taskId) : state.payments,
  },
}))

vi.mock('../src/services/delegation-payment', () => ({
  delegationAccessPort: {
    resolvePayer: async (client: string, agentId: number, refId: string) =>
      state.payerImpl ? state.payerImpl(client, agentId, refId) : state.payerResult,
  },
}))

vi.mock('../src/services/payment-settlements', () => ({
  paymentSettlementsPort: {
    getSettlement: async (_reference: string) => state.settlementResult,
  },
}))

vi.mock('../src/services/payments-bridge', () => ({
  paymentsBridgePort: {
    bindTenantPlan: async (input: unknown) => {
      state.bindCalls += 1
      return state.bindImpl ? state.bindImpl(input) : state.bindResult
    },
  },
}))

import router, { idemStoreStatus } from '../src/routes/internal-payments'
import { config } from '../src/config'

const app = express()
app.use(express.json())
app.use('/internal/v1', router)
// 模拟 G1 的「未知 /internal/v1/* → 标准 404」：G4 不得在未被分配的路径上抢先 401。
app.use((_req, res) => {
  res.status(404).json({ error: { code: 'NOT_FOUND' } })
})

const TOKEN = 'test-internal-token'

const QUOTE = {
  agentId: 7,
  chain: 'base',
  chainId: 8453,
  payTo: '0x00000000000000000000000000000000000000aa',
  asset: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913',
  decimals: 6,
  amount: '1000',
  priceUsdCents: 1,
}

function post(path: string, body: unknown, headers: Record<string, string> = {}) {
  const req = request(app).post(path).set('X-Internal-Token', TOKEN)
  for (const [name, value] of Object.entries(headers)) req.set(name, value)
  return req.send(body as object)
}

beforeEach(() => {
  state.quoteResult = { ok: true, quote: {} }
  state.settleResult = { ok: true, payer: '0xpayer', amount: 1000n, refId: 'x402:0xabc' }
  state.settleImpl = null
  state.keelImpl = null
  state.settleCalls = 0
  state.keelCalls = 0
  state.billCalls = 0
  state.consumed = 7
  state.exceeded = null
  state.redis = null
  state.payments = []
  state.logImpl = null
  state.payerResult = { payer: '0xpayer', allowed: true }
  state.payerImpl = null
  state.settlementResult = null
  state.bindResult = { ok: true }
  state.bindImpl = null
  state.bindCalls = 0
  config.internalIdemAllowMemory = true
})

describe('内部鉴权', () => {
  it('缺少 X-Internal-Token → 401', async () => {
    const res = await request(app).post('/internal/v1/x402/quote').send({ agentId: 7, chain: 'base' })
    expect(res.status).toBe(401)
    expect(res.body.error.code).toBe('INTERNAL_AUTH_MISSING')
  })

  it('令牌错误 → 401', async () => {
    const res = await post('/internal/v1/quota/check', {}, { 'X-Internal-Token': 'wrong' })
    expect(res.status).toBe(401)
    expect(res.body.error.code).toBe('INTERNAL_AUTH_INVALID')
  })
})

describe('x402 报价与挑战（只读）', () => {
  it('quote 成功：amount 序列化为十进制字符串', async () => {
    state.quoteResult = { ok: true, quote: { ...QUOTE, amount: 1000n } }
    const res = await post('/internal/v1/x402/quote', { agentId: 7, chain: 'base' })
    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({ ok: true, quote: { ...QUOTE, amount: '1000' } })
  })

  it('quote 业务失败：200 + { ok:false, code }', async () => {
    state.quoteResult = {
      ok: false,
      code: 'PER_CALL_PRICE_NOT_CONFIGURED',
      message: 'no price',
    }
    const res = await post('/internal/v1/x402/quote', { agentId: 7, chain: 'base' })
    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({ ok: false, code: 'PER_CALL_PRICE_NOT_CONFIGURED' })
  })

  it('challenge：由 quote 组装 v2 挑战', async () => {
    const res = await post('/internal/v1/x402/challenge', {
      quote: QUOTE,
      resourceUrl: 'https://example.test/mcp',
    })
    expect(res.status).toBe(200)
    expect(res.body.challenge).toMatchObject({
      x402Version: 2,
      resource: { url: 'https://example.test/mcp' },
      accepts: [{ network: 'eip155:8453', amount: '1000' }],
    })
  })

  it('payment-tx：header 名大小写归一', async () => {
    const res = await post('/internal/v1/x402/payment-tx', {
      headers: { 'X-PAYMENT': '0xdeadbeef' },
    })
    expect(res.status).toBe(200)
    expect(res.body.txHash).toBe('0xdeadbeef')
  })

  it('keel-supports / keel-accepts', async () => {
    const supports = await post('/internal/v1/x402/keel-supports', { quote: QUOTE })
    expect(supports.body.supported).toBe(true)

    const accepts = await post('/internal/v1/x402/keel-accepts', {
      amount: '1000',
      ctx: { payTo: QUOTE.payTo, includeSolana: false },
    })
    expect(accepts.body.accepts).toEqual([
      { network: 'eip155:8453', amount: '1000', payTo: QUOTE.payTo, includeSolana: false },
    ])
  })
})

describe('x402 settle（写 + 幂等 + 慢调用）', () => {
  it('缺少幂等键 → 400 IDEMPOTENCY_KEY_REQUIRED', async () => {
    const res = await post('/internal/v1/x402/settle', { txHash: '0xabc', quote: QUOTE })
    expect(res.status).toBe(400)
    expect(res.body.error.code).toBe('IDEMPOTENCY_KEY_REQUIRED')
  })

  it('首次结算 → 200；同键同体重放不重复结算', async () => {
    const body = { txHash: '0xabc', quote: QUOTE }
    const first = await post('/internal/v1/x402/settle', body, { 'Idempotency-Key': 'settle-1' })
    expect(first.status).toBe(200)
    expect(first.body).toMatchObject({ ok: true, payer: '0xpayer', amount: '1000' })

    const replay = await post('/internal/v1/x402/settle', body, { 'Idempotency-Key': 'settle-1' })
    expect(replay.status).toBe(200)
    expect(replay.headers['x-idempotent-replay']).toBe('true')
    expect(replay.body).toEqual(first.body)
    expect(state.settleCalls).toBe(1)
  })

  it('同键异体 → 409 IDEMPOTENCY_MISMATCH', async () => {
    await post('/internal/v1/x402/settle', { txHash: '0xabc', quote: QUOTE }, {
      'Idempotency-Key': 'settle-2',
    })
    const res = await post(
      '/internal/v1/x402/settle',
      { txHash: '0xdef', quote: QUOTE },
      { 'Idempotency-Key': 'settle-2' },
    )
    expect(res.status).toBe(409)
    expect(res.body.error.code).toBe('IDEMPOTENCY_MISMATCH')
  })

  it('交易已用 → 200 + { ok:false, code }', async () => {
    state.settleResult = { ok: false, code: 'PAYMENT_TX_USED', message: 'used' }
    const res = await post('/internal/v1/x402/settle', { txHash: '0xabc', quote: QUOTE }, {
      'Idempotency-Key': 'settle-3',
    })
    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({ ok: false, code: 'PAYMENT_TX_USED' })
  })

  it('超时 → 504 INTERNAL_TIMEOUT（retryable）', async () => {
    state.settleImpl = () => new Promise(() => undefined)
    const res = await post('/internal/v1/x402/settle', { txHash: '0xabc', quote: QUOTE }, {
      'Idempotency-Key': 'settle-4',
    })
    expect(res.status).toBe(504)
    expect(res.body.error).toMatchObject({ code: 'INTERNAL_TIMEOUT', retryable: true })
  })

  it('基础设施错误只回固定文案，不回传底层报文（F-3）', async () => {
    state.settleImpl = async () => {
      throw new Error('connect ECONNREFUSED postgres://user:pass@db:5432/app')
    }
    const res = await post('/internal/v1/x402/settle', { txHash: '0xabc', quote: QUOTE }, {
      'Idempotency-Key': 'settle-f3',
    })
    expect(res.status).toBe(503)
    expect(res.body.error).toMatchObject({
      code: 'DEPENDENCY_UNAVAILABLE',
      message: 'dependency unavailable; retry later',
      retryable: true,
    })
    const wire = JSON.stringify(res.body)
    expect(wire).not.toContain('postgres://')
    expect(wire).not.toContain('ECONNREFUSED')
    expect(wire).not.toContain('user:pass')
  })
})

describe('Keel 授权（写 + 幂等）', () => {
  const body = {
    quote: QUOTE,
    resourceUrl: 'https://example.test/mcp',
    request: { ip: '127.0.0.1', headers: { 'PAYMENT-SIGNATURE': 'sig-1' } },
  }

  it('402 挑战不落幂等：付款后的不同 body 可用同键重试', async () => {
    const first = await post('/internal/v1/x402/keel-authorize', body, {
      'Idempotency-Key': 'keel-1',
    })
    expect(first.status).toBe(200)
    expect(first.body).toMatchObject({ action: 'challenge' })

    state.keelImpl = async () => ({ action: 'pass', headers: {}, settled: { txHash: '0xabc' } })
    const second = await post(
      '/internal/v1/x402/keel-authorize',
      { ...body, request: { ip: '127.0.0.1', headers: { 'PAYMENT-SIGNATURE': 'sig-2' } } },
      { 'Idempotency-Key': 'keel-1' },
    )
    expect(second.status).toBe(200)
    expect(second.body).toMatchObject({ action: 'pass' })
  })

  it('超时 → 504 INTERNAL_TIMEOUT（retryable）', async () => {
    state.keelImpl = () => new Promise(() => undefined)
    const res = await post('/internal/v1/x402/keel-authorize', body, {
      'Idempotency-Key': 'keel-2',
    })
    expect(res.status).toBe(504)
    expect(res.body.error).toMatchObject({ code: 'INTERNAL_TIMEOUT', retryable: true })
  })

  it('额度用尽 → 200 + { action:"quota_exhausted" }', async () => {
    state.keelImpl = async () => ({ action: 'quota_exhausted', remaining: 0 })
    const res = await post('/internal/v1/x402/keel-authorize', body, {
      'Idempotency-Key': 'keel-3',
    })
    expect(res.status).toBe(200)
    expect(res.body).toEqual({ action: 'quota_exhausted', remaining: 0 })
  })
})

describe('额度与权益判定', () => {
  it('quota/check 超限：返回 limitType / limit / used', async () => {
    state.exceeded = { limitType: 'daily_quota', limit: 100, used: 100 }
    const res = await post('/internal/v1/quota/check', {
      tenantId: 't1',
      limits: { quotaDaily: 100, quotaMonthly: 3000 },
    })
    expect(res.status).toBe(200)
    expect(res.body).toEqual({ exceeded: { limitType: 'daily_quota', limit: 100, used: 100 } })
  })

  it('quota/usage：redis 与 logs 两种来源', async () => {
    const redis = await post('/internal/v1/quota/usage', { tenantId: 't1' })
    expect(redis.body).toEqual({ daily: 1, monthly: 2, source: 'redis' })

    const logs = await post('/internal/v1/quota/usage', { tenantId: 't1', source: 'logs' })
    expect(logs.body).toEqual({ daily: 3, monthly: 4, source: 'logs' })
  })

  it('access-or-pay 权益缺失：返回 spendCode', async () => {
    const res = await post('/internal/v1/pay/access-or-pay', {
      subscriber: '0xknown',
      agentId: 7,
    })
    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({ allowed: false, spendCode: 'SUBSCRIPTION_REQUIRED' })
  })
})

describe('门禁作用域（B-1：不得吞掉其它单元的 /internal/v1 路径）', () => {
  it('未分配路径无令牌 → 落到标准 404，而不是 G4 的 401', async () => {
    const res = await request(app).post('/internal/v1/nope').send({})
    expect(res.status).toBe(404)
    expect(res.body.error.code).toBe('NOT_FOUND')
  })

  it('本单元路径仍先过门禁：未知子路径无令牌 → 401', async () => {
    const res = await request(app).post('/internal/v1/x402/nope').send({})
    expect(res.status).toBe(401)
    expect(res.body.error.code).toBe('INTERNAL_AUTH_MISSING')
  })

  it('大写变体不得绕过门禁：POST /Credits/Bill → 404', async () => {
    // Express 默认大小写不敏感，若 Router 未设 caseSensitive，大写路径会命中 handler
    // 但绕过 OWNED_PREFIXES 门禁（账本写入）。这里必须落 404。
    const res = await request(app).post('/internal/v1/Credits/Bill').send({})
    expect(res.status).toBe(404)
    expect(res.body.error.code).toBe('NOT_FOUND')
  })

  it('大写变体不得绕过门禁：POST /X402/quote → 404', async () => {
    const res = await request(app).post('/internal/v1/X402/quote').send({})
    expect(res.status).toBe(404)
    expect(res.body.error.code).toBe('NOT_FOUND')
  })
})

describe('幂等存储健康（/api/v1/health.services.idemStore）', () => {
  it('kind 反映 redis / memory / unavailable 三种形态', () => {
    // 无 Redis + 允许内存（测试默认）→ memory
    expect(idemStoreStatus().kind).toBe('memory')

    // 无 Redis + 禁止内存 → unavailable（写端点会 503）
    config.internalIdemAllowMemory = false
    expect(idemStoreStatus().kind).toBe('unavailable')

    // 有 Redis 且已就绪 → redis
    state.redis = { status: 'ready', set: async () => 'OK', get: async () => null, del: async () => 1 }
    expect(idemStoreStatus().kind).toBe('redis')
  })

  it('客户端存在但 status !== ready → unavailable（不能以客户端存在判活）', async () => {
    config.internalIdemAllowMemory = false
    state.redis = {
      status: 'reconnecting',
      set: async () => 'OK',
      get: async () => null,
      del: async () => 1,
    }

    expect(idemStoreStatus().kind).toBe('unavailable')

    const res = await post(
      '/internal/v1/credits/bill',
      { tenantId: 't-not-ready', tokens: 5 },
      { 'Idempotency-Key': 'bill-not-ready' },
    )
    expect(res.status).toBe(503)
    expect(res.body.error).toMatchObject({ code: 'DEPENDENCY_UNAVAILABLE', retryable: true })
    expect(state.billCalls).toBe(0)
  })

  it('lastError 只留错误类别，不泄露连接串/内网地址（B-3）', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const before = idemStoreStatus().failures

    // claim（第一次 SET）成功，complete（第二次 SET）失败 → recordIdemFailure
    let setCalls = 0
    state.redis = {
      status: 'ready',
      set: async () => {
        setCalls += 1
        if (setCalls === 1) return 'OK'
        throw new Error('connect ECONNREFUSED redis://:pass@10.1.2.3:6379')
      },
      get: async () => null,
      del: async () => 1,
    }

    const res = await post(
      '/internal/v1/credits/bill',
      { tenantId: 't-b3', tokens: 3 },
      { 'Idempotency-Key': 'bill-b3' },
    )
    expect(res.status).toBe(200)

    const status = idemStoreStatus()
    expect(status.failures).toBeGreaterThan(before)
    expect(status.lastError).toBe('complete:credits.bill: Error')

    // 对外（/api/v1/health）零泄露
    const wire = JSON.stringify(status)
    expect(wire).not.toContain('redis://')
    expect(wire).not.toContain('10.1.2.3')
    expect(wire).not.toContain('ECONNREFUSED')
    expect(wire).not.toContain(':pass@')

    // 原文仍保留在服务端日志，便于排查
    expect(errSpy).toHaveBeenCalled()
    expect(String(errSpy.mock.calls.at(-1)?.[0] ?? '')).toContain('redis://:pass@10.1.2.3:6379')
    errSpy.mockRestore()
  })
})

describe('credits', () => {
  it('Redis 不可用且未允许内存兜底 → 503 fail-closed（不重复扣款）', async () => {
    config.internalIdemAllowMemory = false
    state.redis = {
      status: 'ready',
      set: async () => {
        throw new Error('redis down')
      },
      get: async () => null,
      del: async () => 0,
    }

    const res = await post(
      '/internal/v1/credits/bill',
      { tenantId: 't-fail', tokens: 500 },
      { 'Idempotency-Key': 'bill-fail-closed' },
    )

    expect(res.status).toBe(503)
    expect(res.body.error).toMatchObject({
      code: 'DEPENDENCY_UNAVAILABLE',
      retryable: true,
    })
    expect(state.billCalls).toBe(0)
  })

  it('Redis 未配置且未允许内存兜底 → 503 fail-closed', async () => {
    config.internalIdemAllowMemory = false
    state.redis = null

    const res = await post(
      '/internal/v1/x402/settle',
      { txHash: '0xabc', quote: QUOTE },
      { 'Idempotency-Key': 'settle-fail-closed' },
    )

    expect(res.status).toBe(503)
    expect(res.body.error).toMatchObject({
      code: 'DEPENDENCY_UNAVAILABLE',
      retryable: true,
    })
    expect(state.settleCalls).toBe(0)
  })

  it('bill 同键重放只记账一次', async () => {
    const body = { tenantId: 't1', tokens: 500 }
    const first = await post('/internal/v1/credits/bill', body, { 'Idempotency-Key': 'bill-1' })
    expect(first.status).toBe(200)
    expect(first.body).toEqual({ ok: true })

    const replay = await post('/internal/v1/credits/bill', body, { 'Idempotency-Key': 'bill-1' })
    expect(replay.headers['x-idempotent-replay']).toBe('true')
    expect(state.billCalls).toBe(1)
  })

  it('consume-overflow 返回实扣数量', async () => {
    const res = await post(
      '/internal/v1/credits/consume-overflow',
      { tenantId: 't1', overflow: 10 },
      { 'Idempotency-Key': 'overflow-1' },
    )
    expect(res.status).toBe(200)
    expect(res.body).toEqual({ consumed: 7, requested: 10 })
  })

  it('monthly-limit 只读', async () => {
    const res = await post('/internal/v1/credits/monthly-limit', { tenantId: 't1' })
    expect(res.status).toBe(200)
    expect(res.body).toEqual({ limit: 123456 })
  })
})

// ── P6-2a：新增 4 条内部端点（G-2~G-5）契约测试 ───────────────────────────

describe('G-2 · /pay/a2a-payment-log（只读，fail-open）', () => {
  it('成功返回 payments', async () => {
    state.payments = [{ id: 1 }, { id: 2 }]
    const res = await post('/internal/v1/pay/a2a-payment-log', { taskId: 5 })
    expect(res.status).toBe(200)
    expect(res.body).toEqual({ payments: [{ id: 1 }, { id: 2 }] })
  })

  it('端口抛错 → 200 空数组（fail-open）', async () => {
    state.logImpl = async () => {
      throw new Error('db down')
    }
    const res = await post('/internal/v1/pay/a2a-payment-log', { taskId: 5 })
    expect(res.status).toBe(200)
    expect(res.body).toEqual({ payments: [] })
  })

  it('taskId 非法 → 400', async () => {
    const res = await post('/internal/v1/pay/a2a-payment-log', { taskId: -1 })
    expect(res.status).toBe(400)
    expect(res.body.error.code).toBe('INVALID_REQUEST')
  })
})

describe('G-3 · /pay/a2a-delegation-access（只读）', () => {
  it('resolve-payer 原样返回判定', async () => {
    state.payerResult = { payer: '0xpayer', allowed: false, reason: 'no delegation' }
    const res = await post('/internal/v1/pay/a2a-delegation-access', {
      op: 'resolve-payer',
      client: 'cl',
      agentId: 7,
      refId: 'a2a:task:5',
    })
    expect(res.status).toBe(200)
    expect(res.body).toEqual({ payer: '0xpayer', allowed: false, reason: 'no delegation' })
  })

  it('assert-top-level 拒绝 → 403 AGENT_ACCESS_DENIED', async () => {
    state.payerResult = { payer: '0xpayer', allowed: false, reason: 'not top level' }
    const res = await post('/internal/v1/pay/a2a-delegation-access', {
      op: 'assert-top-level',
      client: 'cl',
      agentId: 7,
      taskId: 5,
    })
    expect(res.status).toBe(403)
    expect(res.body.error.code).toBe('AGENT_ACCESS_DENIED')
  })

  it('assert-top-level 通过 → 200 { ok:true }', async () => {
    state.payerResult = { payer: '0xpayer', allowed: true }
    const res = await post('/internal/v1/pay/a2a-delegation-access', {
      op: 'assert-top-level',
      client: 'cl',
      agentId: 7,
      taskId: 5,
    })
    expect(res.status).toBe(200)
    expect(res.body).toEqual({ ok: true })
  })

  it('端口抛错 → 503（不误判成 403）', async () => {
    state.payerImpl = async () => {
      throw new Error('dep down')
    }
    const res = await post('/internal/v1/pay/a2a-delegation-access', {
      op: 'resolve-payer',
      client: 'cl',
      agentId: 7,
      refId: 'r',
    })
    expect(res.status).toBe(503)
    expect(res.body.error.code).toBe('DEPENDENCY_UNAVAILABLE')
  })
})

describe('G-5 · /pay/settlement-get（只读）', () => {
  it('命中返回结算单', async () => {
    state.settlementResult = { reference: 'r1', amount: '100' }
    const res = await post('/internal/v1/pay/settlement-get', { reference: 'r1' })
    expect(res.status).toBe(200)
    expect(res.body).toEqual({ settlement: { reference: 'r1', amount: '100' } })
  })

  it('未命中 → 200 + null', async () => {
    const res = await post('/internal/v1/pay/settlement-get', { reference: 'r2' })
    expect(res.status).toBe(200)
    expect(res.body).toEqual({ settlement: null })
  })
})

describe('G-4 · /pay/bind-tenant-plan（写 + 幂等）', () => {
  it('缺幂等键 → 400 IDEMPOTENCY_KEY_REQUIRED，不调用端口', async () => {
    const res = await post('/internal/v1/pay/bind-tenant-plan', {
      subscriber: '0xsub',
      planId: 'pro',
      reference: 'pay_100',
    })
    expect(res.status).toBe(400)
    expect(res.body.error.code).toBe('IDEMPOTENCY_KEY_REQUIRED')
    expect(state.bindCalls).toBe(0)
  })

  it('首次绑定 → 200；同键同体重放只生效一次', async () => {
    const body = { subscriber: '0xsub', planId: 'pro', reference: 'pay_101' }
    const first = await post('/internal/v1/pay/bind-tenant-plan', body, {
      'Idempotency-Key': 'bind-plan:pay_101',
    })
    expect(first.status).toBe(200)
    expect(first.body).toEqual({ ok: true })

    const replay = await post('/internal/v1/pay/bind-tenant-plan', body, {
      'Idempotency-Key': 'bind-plan:pay_101',
    })
    expect(replay.status).toBe(200)
    expect(replay.headers['x-idempotent-replay']).toBe('true')
    expect(state.bindCalls).toBe(1)
  })

  it('同键异体 → 409 IDEMPOTENCY_MISMATCH', async () => {
    const key = 'bind-plan:pay_102'
    await post('/internal/v1/pay/bind-tenant-plan', { subscriber: '0xsub', planId: 'pro', reference: 'pay_102' }, {
      'Idempotency-Key': key,
    })
    const res = await post(
      '/internal/v1/pay/bind-tenant-plan',
      { subscriber: '0xsub', planId: 'pro-max', reference: 'pay_102' },
      { 'Idempotency-Key': key },
    )
    expect(res.status).toBe(409)
    expect(res.body.error.code).toBe('IDEMPOTENCY_MISMATCH')
  })

  it('套餐/租户缺失（not found）→ 404 NOT_FOUND', async () => {
    state.bindImpl = async () => {
      throw new Error('tenant not found')
    }
    const res = await post(
      '/internal/v1/pay/bind-tenant-plan',
      { subscriber: '0xsub', planId: 'pro', reference: 'pay_103' },
      { 'Idempotency-Key': 'bind-plan:pay_103' },
    )
    expect(res.status).toBe(404)
    expect(res.body.error.code).toBe('NOT_FOUND')
  })
})
