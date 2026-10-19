// Actora Gateway — R19.7 A2A 委派按次付费（x402 余额模式）单元测试（WS2 PC-1/PC-2）。
// 覆盖：引擎组合器判权（拥有/订阅放行不扣费）、引擎按次扣费（deductForAccess）、
// ref 幂等短路、rail 回填、余额不足/未启用/未知订阅者拒绝。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const queryMock = vi.hoisted(() => vi.fn())
const PRICE = 1000n

vi.mock('../src/lib/db', () => ({
  getPool: () => ({ query: queryMock }),
}))

vi.mock('../src/services/agent-access', () => ({
  canAccessAgent: vi.fn(),
}))

vi.mock('../src/config', () => ({
  config: { x402Enabled: true, x402PayTo: '0xpayto', x402PriceWei: '1000' },
}))

vi.mock('../src/services/payments', () => ({
  paymentsService: {
    x402: {
      priceWei: () => PRICE,
      available: () => true,
      escrowAddress: (): string | null => null,
    },
    // PC-1：引擎默认组合器 —— 测试中按引擎语义执行注入源（offchain → composer.offchain）。
    resolveAccess: vi.fn(async (s: string, r: unknown, opts?: { composer?: { offchain?: (s: string, r: unknown) => Promise<boolean> } }) => {
      const src = opts?.composer?.offchain
      return src ? src(s, r) : false
    }),
    balanceOf: vi.fn(),
    // PC-2：引擎按次扣费（审计占位 + ref 幂等 + 原子扣减）。
    deductForAccess: vi.fn(),
  },
}))

vi.mock('../src/services/chain-data-reader', () => ({
  log: { info: vi.fn(), warn: vi.fn() },
}))

import { canAccessAgent } from '../src/services/agent-access'
import { paymentsService } from '../src/services/payments'
import { canAccessAgentOrPay } from '../src/services/agent-access-pay'
import { PENDING_RAIL } from '../src/services/a2a-pay-log'

const SUB = '0xabc'
const AGENT = 7

function railUpdate() {
  return queryMock.mock.calls.find((c) => String(c[0]).startsWith('UPDATE a2a_pay_log'))
}

beforeEach(() => {
  vi.clearAllMocks()
  queryMock.mockResolvedValue({ rows: [], rowCount: 1 })
  vi.mocked(canAccessAgent).mockResolvedValue(false)
  vi.mocked(paymentsService.balanceOf).mockResolvedValue(PRICE)
  vi.mocked(paymentsService.deductForAccess).mockResolvedValue({ ok: true })
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('canAccessAgentOrPay (A2A pay-per-call)', () => {
  it('放行：拥有/订阅（mode=subscription，不扣费、不写审计）', async () => {
    vi.mocked(canAccessAgent).mockResolvedValue(true)

    const res = await canAccessAgentOrPay(SUB, AGENT, { refId: 'task:1' })

    expect(res.allowed).toBe(true)
    expect(res.mode).toBe('subscription')
    expect(res.amountWei).toBe('0')
    expect(paymentsService.deductForAccess).not.toHaveBeenCalled()
    expect(queryMock).not.toHaveBeenCalled()
  })

  it('拒绝：x402 未启用（reason 提示订阅/充值）', async () => {
    const { config } = await import('../src/config')
    vi.spyOn(config, 'x402Enabled', 'get').mockReturnValue(false)

    const res = await canAccessAgentOrPay(SUB, AGENT)

    expect(res.allowed).toBe(false)
    expect(res.mode).toBe('denied')
    expect(res.reason).toContain('No subscription')
    expect(paymentsService.deductForAccess).not.toHaveBeenCalled()
  })

  it('拒绝：余额不足（deductForAccess 返回不足 → 提示充值或订阅）', async () => {
    vi.mocked(paymentsService.deductForAccess).mockResolvedValue({ ok: false, reason: 'insufficient_balance' })
    vi.mocked(paymentsService.balanceOf).mockResolvedValue(PRICE - 1n)

    const res = await canAccessAgentOrPay(SUB, AGENT)

    expect(res.allowed).toBe(false)
    expect(res.mode).toBe('denied')
    expect(res.insufficient).toBe(true)
    expect(res.reason).toContain('Insufficient x402 balance')
  })

  it('P1 同源：即便配置 escrow 金库，payment.payTo 仍为当前生效 EOA config.x402PayTo', async () => {
    // 模拟生产：X402_ESCROW_ADDRESS 已配置（escrowAddress() 返回金库地址）
    const orig = paymentsService.x402!.escrowAddress
    paymentsService.x402!.escrowAddress = () => '0xEscrowVault'
    try {
      vi.mocked(paymentsService.deductForAccess).mockResolvedValue({ ok: false, reason: 'insufficient_balance' })
      vi.mocked(paymentsService.balanceOf).mockResolvedValue(PRICE - 1n)

      const res = await canAccessAgentOrPay(SUB, AGENT)

      expect(res.insufficient).toBe(true)
      // 引导地址 = EOA payTo（与 billing/balance、Session Key 白名单同源），而非金库
      expect(res.payment?.payTo).toBe('0xpayto')
      expect(res.payment?.payTo).not.toBe('0xEscrowVault')
    } finally {
      paymentsService.x402!.escrowAddress = orig
    }
  })

  it('放行：余额足够 → deductForAccess 成功 → pay-per-call + rail 回填（默认 x402）', async () => {
    const res = await canAccessAgentOrPay(SUB, AGENT, { refId: 'task:42' })

    expect(res.allowed).toBe(true)
    expect(res.mode).toBe('pay-per-call')
    expect(res.amountWei).toBe('1000')
    // PC-2：扣费经引擎按次扣费（ref = 任务 ref）
    expect(paymentsService.deductForAccess).toHaveBeenCalledWith(SUB.toLowerCase(), String(AGENT), PRICE, { ref: 'task:42' })
    // REQ-4：审计占位回填默认 rail='x402'
    const upd = railUpdate()
    expect(upd).toBeDefined()
    expect(upd![1]).toEqual([SUB.toLowerCase(), AGENT, 'task:42', 'x402', PENDING_RAIL])
  })

  it('放行：显式传 rail（如 sessionKey/mpc）→ 审计回填对应 rail', async () => {
    const res = await canAccessAgentOrPay(SUB, AGENT, { refId: 'task:42', rail: 'sessionKey' })

    expect(res.allowed).toBe(true)
    const upd = railUpdate()
    expect(upd).toBeDefined()
    expect(upd![1]).toEqual([SUB.toLowerCase(), AGENT, 'task:42', 'sessionKey', PENDING_RAIL])
  })

  it('幂等：ref 此前已结算（deductForAccess idempotent）→ 放行、不重复扣费、不回填 rail', async () => {
    vi.mocked(paymentsService.deductForAccess).mockResolvedValue({ ok: true, idempotent: true })

    const res = await canAccessAgentOrPay(SUB, AGENT, { refId: 'task:42' })

    expect(res.allowed).toBe(true)
    expect(res.mode).toBe('pay-per-call')
    expect(res.amountWei).toBe('0')
    expect(railUpdate()).toBeUndefined()
  })

  it('拒绝：扣费返回不足（并发余额不足）→ denied', async () => {
    vi.mocked(paymentsService.deductForAccess).mockResolvedValue({ ok: false, reason: 'insufficient_balance' })

    const res = await canAccessAgentOrPay(SUB, AGENT)

    expect(res.allowed).toBe(false)
    expect(res.mode).toBe('denied')
  })

  it('拒绝：未知订阅者（unknown/空）', async () => {
    const res = await canAccessAgentOrPay('unknown', AGENT)
    expect(res.allowed).toBe(false)
    expect(res.mode).toBe('denied')
    expect(paymentsService.deductForAccess).not.toHaveBeenCalled()
  })
})
