// AgentX Gateway — A2A 委派代付编排单元测试（R19.7 / AItrader REQ-1，共存修法）。
// 覆盖「未订阅 agent 被委派调用」时 resolveDelegationPayer 的代付通道编排：
//   - 拥有/订阅 → 直接放行，不触发代付；
//   - 未订阅且余额不足 → 依次尝试 agent MPC 钱包、端用户 Session Key 自动代付，
//     成功则以代付地址为 payer 重试 canAccessAgentOrPay；
//   - P1 修复（2026-08-29）：payment.payTo 与 Session Key 转账目标同源，均为
//     当前生效 EOA config.x402PayTo——不再指向 escrow 金库地址，挂起任务写入的
//     payment_pay_to / error_message 与 billing/balance.payTo 一致（单一事实源）；
//   - 共存：即便配置了 escrow 金库，Session Key 仍只直转 EOA（x402-pay 模板禁止
//     calldata，无法走 escrow deposit，只能 verify native 路径入账），前端/MPC
//     预存走 escrow.deposit() 的托管路径独立存在；
//   - MPC/Session 全失败 → access.insufficient 保持，交由调用方挂起 awaiting_payment。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const canAccessAgentOrPayMock = vi.hoisted(() => vi.fn())
const tryAutoPayForDelegationMock = vi.hoisted(() => vi.fn())
const trySessionKeyPayForDelegationMock = vi.hoisted(() => vi.fn())

vi.mock('../src/config', () => ({
  config: {
    x402PayTo: '0xEOA_PAY_TO',            // 固定 EOA 转账目标
    x402EscrowAddress: '0xEscrowVault',   // 共存：即使配置了 escrow 金库
  },
}))

vi.mock('../src/services/agent-access-pay', () => ({
  canAccessAgentOrPay: canAccessAgentOrPayMock,
}))

vi.mock('../src/services/agent-payer', () => ({
  tryAutoPayForDelegation: tryAutoPayForDelegationMock,
}))

vi.mock('../src/services/user-session-payer', () => ({
  trySessionKeyPayForDelegation: trySessionKeyPayForDelegationMock,
  isUserSessionPayerEnabled: vi.fn(() => true),
}))

vi.mock('../src/services/chain-data-reader', () => ({
  log: { info: vi.fn(), warn: vi.fn() },
}))

import { config } from '../src/config'
import { resolveDelegationPayer, assertTopLevelTaskAccess } from '../src/services/delegation-payment'

const USER = '0xuser'
const AGENT = 7
const REF = 'task:42'
const SESSION_ADDR = '0xsessionaddr000000000000000000000000'
const MPC_WALLET = '0xmpcwallet0000000000000000000000000'
const PRICE_WEI = '1000000000000000'

/** 余额不足的访问判定（P1 修复后 payment.payTo = 当前生效 EOA config.x402PayTo）。 */
function insufficient(payTo = '0xEOA_PAY_TO') {
  return {
    allowed: false,
    mode: 'denied',
    amountWei: '0',
    insufficient: true,
    payment: { payTo, priceWei: PRICE_WEI },
    reason: 'Insufficient x402 balance',
  }
}

beforeEach(() => {
  vi.clearAllMocks()
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('resolveDelegationPayer — 未订阅 agent 被委派调用', () => {
  it('不代付：拥有/订阅直接放行', async () => {
    canAccessAgentOrPayMock.mockResolvedValueOnce({ allowed: true, mode: 'subscription', amountWei: '0' })

    const { payer, access } = await resolveDelegationPayer(USER, AGENT, REF)

    expect(payer).toBe(USER)
    expect(access.allowed).toBe(true)
    expect(tryAutoPayForDelegationMock).not.toHaveBeenCalled()
    expect(trySessionKeyPayForDelegationMock).not.toHaveBeenCalled()
    // REQ-4：初始判定带 rail='x402'（用户 ledger 扣费）
    expect(canAccessAgentOrPayMock).toHaveBeenCalledWith(USER, AGENT, { refId: REF, rail: 'x402' })
  })

  it('共存：escrow 已配置仍走 Session Key 自动代付，且转账目标固定为 EOA x402PayTo', async () => {
    // 首次判定：未订阅且余额不足（P1 修复后 payment.payTo 即 EOA payTo）
    canAccessAgentOrPayMock.mockResolvedValueOnce(insufficient('0xEOA_PAY_TO'))
    // MPC 钱包未配置/失败 → null
    tryAutoPayForDelegationMock.mockResolvedValueOnce(null)
    // Session Key 代付成功（引擎返回代签的 sessionAddress）
    trySessionKeyPayForDelegationMock.mockResolvedValueOnce(SESSION_ADDR)
    // 以 sessionAddress 为 payer 重试扣费放行
    canAccessAgentOrPayMock.mockResolvedValueOnce({ allowed: true, mode: 'pay-per-call', amountWei: PRICE_WEI })

    const { payer, access } = await resolveDelegationPayer(USER, AGENT, REF)

    expect(access.allowed).toBe(true)
    expect(payer).toBe(SESSION_ADDR)
    // 关键共存断言：Session Key 转账目标 = 配置的 EOA payTo（与 payment.payTo 同源，
    // P1 修复后二者一致，均为 config.x402PayTo，而非 escrow 金库）
    expect(trySessionKeyPayForDelegationMock).toHaveBeenCalledWith({
      userAddress: USER,
      payTo: config.x402PayTo,
      priceWei: PRICE_WEI,
    })
    expect(config.x402EscrowAddress).toBe('0xEscrowVault') // escrow 金库仍配置存续
    expect(trySessionKeyPayForDelegationMock.mock.calls[0][0].payTo).not.toBe('0xEscrowVault')
    // 以 session 地址重试扣费（REQ-4：rail='sessionKey' 标注支付方式）
    expect(canAccessAgentOrPayMock).toHaveBeenLastCalledWith(SESSION_ADDR, AGENT, { refId: REF, rail: 'sessionKey' })
  })

  it('降级链：MPC 成功优先，Session Key 不触发', async () => {
    canAccessAgentOrPayMock.mockResolvedValueOnce(insufficient())
    tryAutoPayForDelegationMock.mockResolvedValueOnce(MPC_WALLET)
    canAccessAgentOrPayMock.mockResolvedValueOnce({ allowed: true, mode: 'pay-per-call', amountWei: PRICE_WEI })

    const { payer, access } = await resolveDelegationPayer(USER, AGENT, REF)

    expect(access.allowed).toBe(true)
    expect(payer).toBe(MPC_WALLET)
    expect(tryAutoPayForDelegationMock.mock.calls[0][0]).toMatchObject({ agentId: AGENT, priceWei: PRICE_WEI })
    expect(trySessionKeyPayForDelegationMock).not.toHaveBeenCalled()
    // REQ-4：MPC 代付成功重试扣费时 rail='mpc'
    expect(canAccessAgentOrPayMock).toHaveBeenLastCalledWith(MPC_WALLET, AGENT, { refId: REF, rail: 'mpc' })
  })

  it('MPC、Session Key 均失败 → access.insufficient 保持（挂起 awaiting_payment）', async () => {
    canAccessAgentOrPayMock.mockResolvedValueOnce(insufficient())
    tryAutoPayForDelegationMock.mockResolvedValueOnce(null)
    trySessionKeyPayForDelegationMock.mockResolvedValueOnce(null)

    const { payer, access } = await resolveDelegationPayer(USER, AGENT, REF)

    expect(payer).toBe(USER)
    expect(access.allowed).toBe(false)
    expect(access.insufficient).toBe(true)
    expect(access.payment?.payTo).toBe('0xEOA_PAY_TO') // 付款引导 = 当前生效 EOA payTo（P1 同源）
  })
})

describe('assertTopLevelTaskAccess — 顶层 on-chain 任务门禁', () => {
  it('拥有/订阅 → 放行，不触发代付', async () => {
    canAccessAgentOrPayMock.mockResolvedValueOnce({ allowed: true, mode: 'subscription', amountWei: '0' })

    await expect(assertTopLevelTaskAccess(USER, AGENT, 42)).resolves.toBeUndefined()
    expect(tryAutoPayForDelegationMock).not.toHaveBeenCalled()
    expect(trySessionKeyPayForDelegationMock).not.toHaveBeenCalled()
  })

  it('余额不足但 Session Key 自动代付成功 → 放行（转账目标固定 EOA x402PayTo）', async () => {
    canAccessAgentOrPayMock.mockResolvedValueOnce(insufficient('0xEOA_PAY_TO'))
    tryAutoPayForDelegationMock.mockResolvedValueOnce(null)
    trySessionKeyPayForDelegationMock.mockResolvedValueOnce(SESSION_ADDR)
    canAccessAgentOrPayMock.mockResolvedValueOnce({ allowed: true, mode: 'pay-per-call', amountWei: PRICE_WEI })

    await expect(assertTopLevelTaskAccess(USER, AGENT, 42)).resolves.toBeUndefined()
    expect(trySessionKeyPayForDelegationMock).toHaveBeenCalledWith({
      userAddress: USER,
      payTo: config.x402PayTo,
      priceWei: PRICE_WEI,
    })
  })

  it('MPC、Session Key 均失败 → 抛 AwaitingPaymentError（挂起 awaiting_payment，refId=task:{taskId}）', async () => {
    canAccessAgentOrPayMock.mockResolvedValueOnce(insufficient())
    tryAutoPayForDelegationMock.mockResolvedValueOnce(null)
    trySessionKeyPayForDelegationMock.mockResolvedValueOnce(null)

    await expect(assertTopLevelTaskAccess(USER, AGENT, 42)).rejects.toMatchObject({
      name: 'AwaitingPaymentError',
      rootTaskId: 42,
      payer: USER,
      targetAgentId: AGENT,
      payTo: '0xEOA_PAY_TO',
      priceWei: PRICE_WEI,
      refId: 'task:42',
      payOptions: { prepay: true, sessionKey: true },
    })
  })

  it('无付款 rail（unknown subscriber）→ 直接抛错失败（不挂起 awaiting_payment）', async () => {
    canAccessAgentOrPayMock.mockResolvedValueOnce({
      allowed: false, mode: 'denied', amountWei: '0', reason: 'unknown subscriber',
    })

    await expect(assertTopLevelTaskAccess('unknown', AGENT, 42)).rejects.toThrow('No access to Agent #7')
  })
})