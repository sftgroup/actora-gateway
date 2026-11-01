// Actora Gateway — A2A 委派按次付费（session key 模式）单元测试。
// 2026-10-22 口径：保留 x402 的 402 + 凭证 + verify 语义，签名人换成受花费策略
// 约束的 session key；预充值余额轨道已下线。
// 覆盖：拥有/订阅放行不扣费、未授权 402（NO_SESSION_AUTH）、策略拒绝/待审批、
// 签付成功返回链上凭证、支付失败、ref 幂等短路。
import { describe, it, expect, vi, beforeEach } from 'vitest'

const queryMock = vi.hoisted(() => vi.fn())
const resolveAccessMock = vi.hoisted(() => vi.fn())
const resolveAgentPayoutMock = vi.hoisted(() => vi.fn())
const loadSpendSessionMock = vi.hoisted(() => vi.fn())
const payWithSessionKeyMock = vi.hoisted(() => vi.fn())
const authorizeSpendMock = vi.hoisted(() => vi.fn())
const isSpendPolicyEnabledMock = vi.hoisted(() => vi.fn())
const recordSpendEventMock = vi.hoisted(() => vi.fn())

const PRICE = 1000n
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

vi.mock('../src/services/x402', () => ({
  priceWei: () => PRICE,
}))

vi.mock('../src/services/spend-policy', () => ({
  authorizeSpend: authorizeSpendMock,
  isSpendPolicyEnabled: isSpendPolicyEnabledMock,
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
  payWithSessionKey: payWithSessionKeyMock,
}))

vi.mock('../src/services/chain-data-reader', () => ({
  log: { info: vi.fn(), warn: vi.fn() },
}))

import { canAccessAgentOrPay } from '../src/services/agent-access-pay'

const SESSION = { accountAddress: '0xaccount', slot: 0, policy: {} }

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
  resolveAgentPayoutMock.mockResolvedValue({ payTo: PAYEE, source: 'configured' })
  loadSpendSessionMock.mockResolvedValue(SESSION)
  isSpendPolicyEnabledMock.mockReturnValue(true)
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

  it('拒绝：无 session 授权 → 402 要求（NO_SESSION_AUTH + payTo/priceWei）', async () => {
    loadSpendSessionMock.mockResolvedValue(null)

    const res = await canAccessAgentOrPay(SUB, AGENT, { refId: 'task:2' })

    expect(res.allowed).toBe(false)
    expect(res.insufficient).toBe(true)
    expect(res.spendCode).toBe('NO_SESSION_AUTH')
    expect(res.payment).toEqual({ payTo: PAYEE, priceWei: '1000' })
    expect(payWithSessionKeyMock).not.toHaveBeenCalled()
  })

  it('拒绝：策略未启用 → POLICY_DISABLED', async () => {
    isSpendPolicyEnabledMock.mockReturnValue(false)

    const res = await canAccessAgentOrPay(SUB, AGENT, { refId: 'task:3' })

    expect(res.allowed).toBe(false)
    expect(res.spendCode).toBe('POLICY_DISABLED')
    expect(payWithSessionKeyMock).not.toHaveBeenCalled()
  })

  it('拒绝：策略闸门拒绝（单笔超限）→ 透传 spendCode', async () => {
    authorizeSpendMock.mockResolvedValue({
      allow: false, code: 'PER_TX_LIMIT', reason: '单笔超限', decision: 'deny', remainingWei: '0',
    })

    const res = await canAccessAgentOrPay(SUB, AGENT, { refId: 'task:4' })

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

    const res = await canAccessAgentOrPay(SUB, AGENT, { refId: 'task:5' })

    expect(res.allowed).toBe(false)
    expect(res.spendCode).toBe('APPROVAL_REQUIRED')
    expect(res.approvalId).toBe(91)
  })

  it('放行：session key 签付并 verify 成功 → pay-per-call + 链上凭证', async () => {
    const res = await canAccessAgentOrPay(SUB, AGENT, { refId: 'task:42' })

    expect(res.allowed).toBe(true)
    expect(res.mode).toBe('pay-per-call')
    expect(res.amountWei).toBe('1000')
    expect(payWithSessionKeyMock).toHaveBeenCalledWith({
      subscriber: SUB, chain: 'bsc', payee: PAYEE, amount: PRICE, session: SESSION,
    })
    expect(res.credential).toEqual({ txHash: '0xtx', userOpHash: '0xuserop' })
    // 审计流水（按 ref / tx 幂等）与花费事件都要落库
    expect(queryMock).toHaveBeenCalledWith(
      expect.stringContaining('INSERT INTO a2a_pay_log'),
      [SUB, AGENT, '1000', 'task:42', 'sessionKey'],
    )
    expect(recordSpendEventMock).toHaveBeenCalledWith(
      expect.objectContaining({ subscriber: SUB, refId: 'task:42', txHash: '0xtx', rail: 'sessionKey' }),
    )
  })

  it('拒绝：签付/上链失败 → PAYMENT_FAILED', async () => {
    payWithSessionKeyMock.mockRejectedValue(new Error('bundler rejected'))

    const res = await canAccessAgentOrPay(SUB, AGENT, { refId: 'task:6' })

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

describe('按次单价来源（上架记录优先）', () => {
  /** 让上架表返回指定按次价；其余查询沿用默认实现。 */
  function mockListingPrice(priceWei: string | null) {
    queryMock.mockImplementation(async (sql: string) => {
      if (String(sql).includes('FROM agent_listings')) {
        return { rows: priceWei === null ? [] : [{ price_wei: priceWei }], rowCount: priceWei === null ? 0 : 1 }
      }
      if (String(sql).includes('SELECT 1 FROM a2a_pay_log')) return { rows: [], rowCount: 0 }
      return { rows: [], rowCount: 1 }
    })
  }

  it('开发者声明了按次价 → 402 报价用该价', async () => {
    mockListingPrice('2500000')
    loadSpendSessionMock.mockResolvedValue(null)

    const res = await canAccessAgentOrPay(SUB, AGENT, { refId: 'task:price-1' })

    expect(res.spendCode).toBe('NO_SESSION_AUTH')
    expect(res.payment).toEqual({ payTo: PAYEE, priceWei: '2500000' })
  })

  it('声明了按次价 → 签付金额与审计流水同样用该价', async () => {
    mockListingPrice('2500000')

    const res = await canAccessAgentOrPay(SUB, AGENT, { refId: 'task:price-2' })

    expect(res.allowed).toBe(true)
    expect(res.amountWei).toBe('2500000')
    expect(authorizeSpendMock).toHaveBeenCalledWith(
      SUB,
      expect.objectContaining({ amountWei: '2500000', targetAgentId: AGENT }),
    )
    expect(payWithSessionKeyMock).toHaveBeenCalledWith(
      expect.objectContaining({ amount: 2500000n }),
    )
    expect(queryMock).toHaveBeenCalledWith(
      expect.stringContaining('INSERT INTO a2a_pay_log'),
      [SUB, AGENT, '2500000', 'task:price-2', 'sessionKey'],
    )
  })

  it('未声明按次价 → 回退平台全局单价', async () => {
    mockListingPrice(null)
    loadSpendSessionMock.mockResolvedValue(null)

    const res = await canAccessAgentOrPay(SUB, AGENT, { refId: 'task:price-3' })

    expect(res.payment).toEqual({ payTo: PAYEE, priceWei: '1000' })
  })

  it('上架表读失败 → 回退平台全局单价（不阻塞调用）', async () => {
    queryMock.mockImplementation(async (sql: string) => {
      if (String(sql).includes('FROM agent_listings')) throw new Error('db down')
      if (String(sql).includes('SELECT 1 FROM a2a_pay_log')) return { rows: [], rowCount: 0 }
      return { rows: [], rowCount: 1 }
    })

    const res = await canAccessAgentOrPay(SUB, AGENT, { refId: 'task:price-4' })

    expect(res.allowed).toBe(true)
    expect(res.amountWei).toBe('1000')
  })

  it('中心化 Agent（负 ID）不读上架价，走全局单价', async () => {
    mockListingPrice('999999999')
    loadSpendSessionMock.mockResolvedValue(null)

    const res = await canAccessAgentOrPay(SUB, -2, { refId: 'task:price-5' })

    expect(res.payment).toEqual({ payTo: PAYEE, priceWei: '1000' })
    expect(queryMock).not.toHaveBeenCalledWith(
      expect.stringContaining('FROM agent_listings'),
      expect.anything(),
    )
  })
})
