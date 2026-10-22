// Actora Gateway — A2A 委派访问编排单元测试。
// 2026-10-22 口径：按次调用不再走预充值余额，也不需要「先代付再重试」。
//   - 拥有/订阅 → 放行；
//   - 未订阅 → canAccessAgentOrPay 内部用 session key 授权额度校验并记账；
//   - 未授权 / 超限 / 待审批 → access.insufficient=true，由调用方挂起 awaiting_payment。
import { describe, it, expect, vi, beforeEach } from 'vitest'

const canAccessAgentOrPayMock = vi.hoisted(() => vi.fn())

vi.mock('../src/config', () => ({
  config: { sessionKeyChain: 'bsc' },
}))

vi.mock('../src/services/agent-access-pay', () => ({
  canAccessAgentOrPay: canAccessAgentOrPayMock,
}))

import { resolveDelegationPayer, assertTopLevelTaskAccess } from '../src/services/delegation-payment'

const USER = '0xuser'
const AGENT = 7
const REF = 'task:42'
const PRICE_WEI = '1000000000000000'

/** 未授权 / 超限的访问判定。 */
function insufficient(extra: Record<string, unknown> = {}) {
  return {
    allowed: false,
    mode: 'denied',
    amountWei: '0',
    insufficient: true,
    payment: { payTo: '0xPAYEE', priceWei: PRICE_WEI },
    reason: '未授权：请先创建受花费策略约束的 session key',
    spendCode: 'NO_SESSION_AUTH',
    ...extra,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('resolveDelegationPayer — 未订阅 agent 被委派调用', () => {
  it('拥有/订阅直接放行，payer 始终是任务客户端地址', async () => {
    canAccessAgentOrPayMock.mockResolvedValueOnce({ allowed: true, mode: 'subscription', amountWei: '0' })

    const { payer, access } = await resolveDelegationPayer(USER, AGENT, REF)

    expect(payer).toBe(USER)
    expect(access.allowed).toBe(true)
    expect(canAccessAgentOrPayMock).toHaveBeenCalledWith(USER, AGENT, { refId: REF, chain: 'bsc' })
  })

  it('未授权 → insufficient 保持，并投影花费策略码', async () => {
    canAccessAgentOrPayMock.mockResolvedValueOnce(insufficient())

    const { payer, access, spend } = await resolveDelegationPayer(USER, AGENT, REF)

    expect(payer).toBe(USER)
    expect(access.allowed).toBe(false)
    expect(access.insufficient).toBe(true)
    expect(spend).toMatchObject({ allow: false, code: 'NO_SESSION_AUTH', decision: 'deny' })
  })

  it('待审批 → spend.decision = needs_approval 且带 approvalId', async () => {
    canAccessAgentOrPayMock.mockResolvedValueOnce(
      insufficient({ spendCode: 'APPROVAL_REQUIRED', approvalId: 91, reason: '超过审批阈值' }),
    )

    const { spend } = await resolveDelegationPayer(USER, AGENT, REF)

    expect(spend).toMatchObject({ code: 'APPROVAL_REQUIRED', decision: 'needs_approval', approvalId: 91 })
  })
})

describe('assertTopLevelTaskAccess — 顶层 on-chain 任务门禁', () => {
  it('拥有/订阅 → 放行', async () => {
    canAccessAgentOrPayMock.mockResolvedValueOnce({ allowed: true, mode: 'subscription', amountWei: '0' })

    await expect(assertTopLevelTaskAccess(USER, AGENT, 42)).resolves.toBeUndefined()
  })

  it('未授权 → 抛 AwaitingPaymentError（prepay 已下线）', async () => {
    canAccessAgentOrPayMock.mockResolvedValueOnce(insufficient())

    await expect(assertTopLevelTaskAccess(USER, AGENT, 42)).rejects.toMatchObject({
      name: 'AwaitingPaymentError',
      rootTaskId: 42,
      payer: USER,
      targetAgentId: AGENT,
      payTo: '0xPAYEE',
      priceWei: PRICE_WEI,
      refId: 'task:42',
      payOptions: { prepay: false, sessionKey: true },
    })
  })

  it('无付款 rail（unknown subscriber）→ 直接抛错失败（不挂起 awaiting_payment）', async () => {
    canAccessAgentOrPayMock.mockResolvedValueOnce({
      allowed: false, mode: 'denied', amountWei: '0', reason: 'unknown subscriber',
    })

    await expect(assertTopLevelTaskAccess('unknown', AGENT, 42)).rejects.toThrow('No access to Agent #7')
  })

  it('待审批 → awaiting_payment 携带 spendPolicy', async () => {
    canAccessAgentOrPayMock.mockResolvedValueOnce(
      insufficient({ spendCode: 'APPROVAL_REQUIRED', reason: '超过审批阈值', approvalId: 91 }),
    )

    await expect(assertTopLevelTaskAccess(USER, AGENT, 42)).rejects.toMatchObject({
      name: 'AwaitingPaymentError',
      payOptions: {
        prepay: false,
        sessionKey: true,
        spendPolicy: { code: 'APPROVAL_REQUIRED', reason: '超过审批阈值', approvalId: 91 },
      },
    })
  })
})
