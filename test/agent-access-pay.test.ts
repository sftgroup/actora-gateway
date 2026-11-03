// Actora Gateway — A2A 委派按次付费（session key 模式）单元测试。
// 082 口径：按次固定 USDC 结算 —— 单价来自开发者定价（美元美分），无全局兜底；
// session 的 tokenCap 必须覆盖 USDC transfer，否则拒绝并引导重新授权。
// 覆盖：拥有/订阅放行不扣费、未定价拒绝、未授权 402（NO_SESSION_AUTH）、
// 缺 USDC tokenCap / 超会话上限、策略拒绝/待审批、签付成功返回链上凭证、
// 支付失败、ref 幂等短路。
import { describe, it, expect, vi, beforeEach } from 'vitest'

const queryMock = vi.hoisted(() => vi.fn())
const resolveAccessMock = vi.hoisted(() => vi.fn())
const resolveAgentPayoutMock = vi.hoisted(() => vi.fn())
const resolvePerCallCentsMock = vi.hoisted(() => vi.fn())
const keelUsdcForMock = vi.hoisted(() => vi.fn())
const loadSpendSessionMock = vi.hoisted(() => vi.fn())
const sessionTokenCapMock = vi.hoisted(() => vi.fn())
const payWithSessionKeyMock = vi.hoisted(() => vi.fn())
const authorizeSpendMock = vi.hoisted(() => vi.fn())
const isSpendPolicyEnabledMock = vi.hoisted(() => vi.fn())
const recordSpendEventMock = vi.hoisted(() => vi.fn())

/** $1.00 / 次 → USDC 6 位 = 1000000。 */
const PRICE_CENTS = 100
const PRICE_UNITS = 1_000_000n
const USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913'
const SUB = '0xabc'
const AGENT = 7
const PAYEE = '0xpayee'

vi.mock('../src/lib/db', () => ({
  getPool: () => ({ query: queryMock }),
}))

vi.mock('../src/lib/account-lock', () => ({
  accountLockKey: (a: string, c: string) => `${c}:${a}`,
  withAccountLock: async (_key: string, fn: () => Promise<unknown>) => fn(),
}))

vi.mock('../src/services/agent-access', () => ({
  canAccessAgent: vi.fn(async () => false),
}))

vi.mock('../src/config', () => ({
  config: { sessionKeyChain: 'bsc' },
}))

vi.mock('../src/services/payments', () => ({
  paymentsService: { resolveAccess: resolveAccessMock },
}))

vi.mock('../src/services/spend-policy', () => ({
  authorizeSpend: authorizeSpendMock,
  recordSpendEvent: recordSpendEventMock,
}))

vi.mock('../src/services/agent-chain', () => ({
  parseAgentChain: (c: string) => c,
}))

// 收款方改为 agents.payout_address（迁移 062）：未配置 → 不生成 402、直接拒绝。
vi.mock('../src/services/agent-payout', () => ({
  resolveAgentPayee: resolveAgentPayoutMock,
}))

vi.mock('../src/services/session-pay', () => ({
  loadSpendSession: loadSpendSessionMock,
  sessionTokenCap: sessionTokenCapMock,
  payWithSessionKey: payWithSessionKeyMock,
}))

// 单价解析只替换「读库」部分，美分 → 最小单位的换算用真实实现。
vi.mock('../src/services/per-call-price', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/services/per-call-price')>()
  return { ...actual, resolvePerCallUsdCents: resolvePerCallCentsMock }
})

vi.mock('../src/lib/aa-keel', () => ({
  keelUsdcFor: keelUsdcForMock,
}))

vi.mock('../src/services/chain-data-reader', () => ({
  log: { info: vi.fn(), warn: vi.fn() },
}))

import { canAccessAgentOrPay } from '../src/services/agent-access-pay'

const SESSION = { accountAddress: '0xaccount', sessionId: 's1', slot: 0, policy: {}, validUntil: 0, sessionKeyEnc: 'k', moduleVersion: 'v1' }

/** 审计表查询：默认「无已付记录」。 */
function mockDb(opts?: { alreadyPaid?: boolean }) {
  queryMock.mockImplementation(async (sql: string) => {
    if (String(sql).includes('SELECT 1 FROM a2a_pay_log')) {
      return { rows: opts?.alreadyPaid ? [{ '?column?': 1 }] : [], rowCount: 0 }
    }
    return { rows: [], rowCount: 1 }
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  mockDb()
  resolveAccessMock.mockResolvedValue(false)
  resolvePerCallCentsMock.mockResolvedValue(PRICE_CENTS)
  keelUsdcForMock.mockReturnValue({ address: USDC, decimals: 6, symbol: 'USDC' })
  resolveAgentPayoutMock.mockResolvedValue({ payTo: PAYEE, source: 'configured' })
  loadSpendSessionMock.mockResolvedValue(SESSION)
  sessionTokenCapMock.mockReturnValue(100_000_000n) // 100 USDC
  authorizeSpendMock.mockResolvedValue({
    allow: true, code: 'ALLOW', reason: '', decision: 'allow', remainingWei: '0',
  })
  payWithSessionKeyMock.mockResolvedValue({ txHash: '0xtx', userOpHash: '0xuserop' })
  recordSpendEventMock.mockResolvedValue(undefined)
})

describe('canAccessAgentOrPay (A2A pay-per-call)', () => {
  it('放行：拥有/订阅（mode=subscription，不签付、不写审计）', async () => {
    resolveAccessMock.mockResolvedValue(true)

    const res = await canAccessAgentOrPay(SUB, AGENT, { refId: 'task:1' })

    expect(res.allowed).toBe(true)
    expect(res.mode).toBe('subscription')
    expect(payWithSessionKeyMock).not.toHaveBeenCalled()
    expect(queryMock).not.toHaveBeenCalled()
  })

  it('拒绝：未知订阅者（unknown/空）', async () => {
    const res = await canAccessAgentOrPay('unknown', AGENT)
    expect(res.allowed).toBe(false)
    expect(res.mode).toBe('denied')
    expect(payWithSessionKeyMock).not.toHaveBeenCalled()
  })

  it('拒绝：未设置按次价 → 无全局兜底，不生成 402', async () => {
    resolvePerCallCentsMock.mockResolvedValue(null)

    const res = await canAccessAgentOrPay(SUB, AGENT, { refId: 'task:noprice' })

    expect(res.allowed).toBe(false)
    expect(res.spendCode).toBe('PER_CALL_PRICE_NOT_CONFIGURED')
    expect(res.payment).toBeUndefined()
    expect(loadSpendSessionMock).not.toHaveBeenCalled()
    expect(payWithSessionKeyMock).not.toHaveBeenCalled()
  })

  it('拒绝：未配置 payout_address → 不生成 402（PAYOUT_NOT_CONFIGURED）', async () => {
    resolveAgentPayoutMock.mockResolvedValue(null)

    const res = await canAccessAgentOrPay(SUB, AGENT, { refId: 'task:payout' })

    expect(res.allowed).toBe(false)
    expect(res.mode).toBe('denied')
    expect(res.spendCode).toBe('PAYOUT_NOT_CONFIGURED')
    expect(res.payment).toBeUndefined()
    expect(loadSpendSessionMock).not.toHaveBeenCalled()
    expect(payWithSessionKeyMock).not.toHaveBeenCalled()
  })

  it('拒绝：无 session 授权 → 402 要求（NO_SESSION_AUTH + USDC 报价）', async () => {
    loadSpendSessionMock.mockResolvedValue(null)

    const res = await canAccessAgentOrPay(SUB, AGENT, { refId: 'task:2' })

    expect(res.allowed).toBe(false)
    expect(res.insufficient).toBe(true)
    expect(res.spendCode).toBe('NO_SESSION_AUTH')
    expect(res.payment).toEqual({
      payTo: PAYEE,
      priceWei: '1000000',
      token: USDC,
      tokenSymbol: 'USDC',
      tokenDecimals: 6,
      priceUsdCents: PRICE_CENTS,
    })
    expect(payWithSessionKeyMock).not.toHaveBeenCalled()
  })

  it('拒绝：session 未授权 USDC（缺 tokenCap）→ PER_CALL_TOKEN_NOT_AUTHORIZED', async () => {
    sessionTokenCapMock.mockReturnValue(null)

    const res = await canAccessAgentOrPay(SUB, AGENT, { refId: 'task:3' })

    expect(res.allowed).toBe(false)
    expect(res.insufficient).toBe(true)
    expect(res.spendCode).toBe('PER_CALL_TOKEN_NOT_AUTHORIZED')
    expect(res.payment?.token).toBe(USDC)
    expect(authorizeSpendMock).not.toHaveBeenCalled()
    expect(payWithSessionKeyMock).not.toHaveBeenCalled()
  })

  it('拒绝：单次价超过会话授权上限 → PER_CALL_TOKEN_CAP_EXCEEDED', async () => {
    sessionTokenCapMock.mockReturnValue(PRICE_UNITS - 1n)

    const res = await canAccessAgentOrPay(SUB, AGENT, { refId: 'task:4' })

    expect(res.spendCode).toBe('PER_CALL_TOKEN_CAP_EXCEEDED')
    expect(payWithSessionKeyMock).not.toHaveBeenCalled()
  })

  it('策略开关关闭 → 仍按次放行（flag 只管策略校验，不是按次开关）', async () => {
    authorizeSpendMock.mockResolvedValue({
      allow: true, code: 'POLICY_DISABLED', reason: '花费策略未启用', decision: 'allow', remainingWei: '0',
    })

    const res = await canAccessAgentOrPay(SUB, AGENT, { refId: 'task:5' })

    expect(res.allowed).toBe(true)
    expect(res.mode).toBe('pay-per-call')
    expect(payWithSessionKeyMock).toHaveBeenCalledTimes(1)
  })

  it('拒绝：策略闸门拒绝（单笔超限）→ 透传 spendCode', async () => {
    authorizeSpendMock.mockResolvedValue({
      allow: false, code: 'PER_TX_LIMIT', reason: '单笔超限', decision: 'deny', remainingWei: '0',
    })

    const res = await canAccessAgentOrPay(SUB, AGENT, { refId: 'task:6' })

    expect(res.allowed).toBe(false)
    expect(res.insufficient).toBe(true)
    expect(res.spendCode).toBe('PER_TX_LIMIT')
    expect(payWithSessionKeyMock).not.toHaveBeenCalled()
  })

  it('待审批 → insufficient + approvalId', async () => {
    authorizeSpendMock.mockResolvedValue({
      allow: false, code: 'APPROVAL_REQUIRED', reason: '超过审批阈值',
      decision: 'needs_approval', remainingWei: '0', approvalId: 91,
    })

    const res = await canAccessAgentOrPay(SUB, AGENT, { refId: 'task:7' })

    expect(res.allowed).toBe(false)
    expect(res.spendCode).toBe('APPROVAL_REQUIRED')
    expect(res.approvalId).toBe(91)
  })

  it('放行：session key 签一笔 USDC 并 verify 成功 → pay-per-call + 链上凭证', async () => {
    const res = await canAccessAgentOrPay(SUB, AGENT, { refId: 'task:42' })

    expect(res.allowed).toBe(true)
    expect(res.mode).toBe('pay-per-call')
    expect(res.amountWei).toBe('1000000')
    expect(payWithSessionKeyMock).toHaveBeenCalledWith({
      subscriber: SUB, chain: 'bsc', payee: PAYEE, amount: PRICE_UNITS, token: USDC, session: SESSION,
    })
    expect(res.credential).toEqual({ txHash: '0xtx', userOpHash: '0xuserop' })
    // 策略校验必须走代币口径（否则 6 位金额会被当成 wei 比较）。
    expect(authorizeSpendMock).toHaveBeenCalledWith(
      SUB,
      expect.objectContaining({ amountWei: '1000000', token: USDC, targetAgentId: AGENT }),
    )
    // 审计流水（按 ref / tx 幂等）带 token 列。
    expect(queryMock).toHaveBeenCalledWith(
      expect.stringContaining('INSERT INTO a2a_pay_log'),
      [SUB, AGENT, '1000000', 'task:42', 'sessionKey', USDC],
    )
    expect(recordSpendEventMock).toHaveBeenCalledWith(
      expect.objectContaining({
        subscriber: SUB, amountWei: '1000000', token: USDC, refId: 'task:42', txHash: '0xtx', rail: 'sessionKey',
      }),
    )
  })

  it('拒绝：签付/上链失败 → PAYMENT_FAILED', async () => {
    payWithSessionKeyMock.mockRejectedValue(new Error('bundler rejected'))

    const res = await canAccessAgentOrPay(SUB, AGENT, { refId: 'task:8' })

    expect(res.allowed).toBe(false)
    expect(res.insufficient).toBe(true)
    expect(res.spendCode).toBe('PAYMENT_FAILED')
  })

  it('幂等：同一 ref 已付过 → 放行、不重复签付', async () => {
    mockDb({ alreadyPaid: true })

    const res = await canAccessAgentOrPay(SUB, AGENT, { refId: 'task:42' })

    expect(res.allowed).toBe(true)
    expect(res.mode).toBe('pay-per-call')
    expect(res.amountWei).toBe('0')
    expect(payWithSessionKeyMock).not.toHaveBeenCalled()
  })
})

describe('按次单价来源（开发者定价，美元美分）', () => {
  it('开发者定价 $0.25 → 402 报价按 USDC 6 位折算', async () => {
    resolvePerCallCentsMock.mockResolvedValue(25)
    loadSpendSessionMock.mockResolvedValue(null)

    const res = await canAccessAgentOrPay(SUB, AGENT, { refId: 'task:price-1' })

    expect(res.spendCode).toBe('NO_SESSION_AUTH')
    expect(res.payment).toMatchObject({ priceWei: '250000', priceUsdCents: 25, token: USDC })
  })

  it('18 位精度的 USDC 链：$0.25 → 25e16（与 6 位链不可混用）', async () => {
    resolvePerCallCentsMock.mockResolvedValue(25)
    keelUsdcForMock.mockReturnValue({ address: USDC, decimals: 18, symbol: 'USDC' })
    loadSpendSessionMock.mockResolvedValue(null)

    const res = await canAccessAgentOrPay(SUB, AGENT, { refId: 'task:price-2' })

    expect(res.payment).toMatchObject({ priceWei: '250000000000000000', tokenDecimals: 18 })
  })

  it('中心化 Agent（负 ID）同样用开发者定价（chain=central 由解析层处理）', async () => {
    resolvePerCallCentsMock.mockResolvedValue(300)
    loadSpendSessionMock.mockResolvedValue(null)

    const res = await canAccessAgentOrPay(SUB, -2, { refId: 'task:price-3' })

    expect(res.payment).toMatchObject({ priceWei: '3000000', priceUsdCents: 300 })
    expect(resolvePerCallCentsMock).toHaveBeenCalledWith(-2, 'bsc')
  })
})
