// Actora Gateway — A2A 委派访问编排单元测试。
//
// 2026-11-08：按次自动代扣（session key）随 AA 下线。口径收敛为：
//   拥有/订阅 → 放行；未订阅 → 任务直接失败（提示需订阅），不再挂起 awaiting_payment。
import { describe, it, expect, vi, beforeEach } from 'vitest'

const canAccessAgentOrPayMock = vi.hoisted(() => vi.fn())

vi.mock('../src/config', () => ({
  config: { perCallChain: 'bsc' },
}))

vi.mock('../src/services/agent-access-pay', () => ({
  canAccessAgentOrPay: canAccessAgentOrPayMock,
}))

import { resolveDelegationPayer, assertTopLevelTaskAccess } from '../src/services/delegation-payment'

const USER = '0xuser'
const AGENT = 7
const REF = 'task:42'

/** 未订阅的访问判定（402 载荷）。 */
function denied(extra: Record<string, unknown> = {}) {
  return {
    allowed: false,
    mode: 'denied',
    amountWei: '0',
    insufficient: true,
    payment: { payTo: '0xPAYEE', priceWei: '1000000000000000' },
    reason: 'Agent #7 需要订阅后才能调用',
    spendCode: 'SUBSCRIPTION_REQUIRED',
    ...extra,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('resolveDelegationPayer', () => {
  it('拥有/订阅直接放行，payer 始终是任务客户端地址', async () => {
    canAccessAgentOrPayMock.mockResolvedValueOnce({ allowed: true, mode: 'subscription', amountWei: '0' })

    const { payer, access } = await resolveDelegationPayer(USER, AGENT, REF)

    expect(payer).toBe(USER)
    expect(access.allowed).toBe(true)
    expect(canAccessAgentOrPayMock).toHaveBeenCalledWith(USER, AGENT, { chain: 'bsc' })
  })

  it('未订阅 → 原样返回 access（由调用方判定任务失败）', async () => {
    canAccessAgentOrPayMock.mockResolvedValueOnce(denied())

    const { payer, access } = await resolveDelegationPayer(USER, AGENT, REF)

    expect(payer).toBe(USER)
    expect(access.allowed).toBe(false)
    expect(access.spendCode).toBe('SUBSCRIPTION_REQUIRED')
  })
})

describe('assertTopLevelTaskAccess — 顶层 on-chain 任务门禁', () => {
  it('拥有/订阅 → 放行', async () => {
    canAccessAgentOrPayMock.mockResolvedValueOnce({ allowed: true, mode: 'subscription', amountWei: '0' })

    await expect(assertTopLevelTaskAccess(USER, AGENT, 42)).resolves.toBeUndefined()
  })

  it('未订阅 → 直接抛错失败（不挂起 awaiting_payment）', async () => {
    canAccessAgentOrPayMock.mockResolvedValueOnce(denied())

    await expect(assertTopLevelTaskAccess(USER, AGENT, 42)).rejects.toThrow('No access to Agent #7')
  })

  it('无付款 rail（unknown subscriber）→ 直接抛错失败', async () => {
    canAccessAgentOrPayMock.mockResolvedValueOnce({
      allowed: false, mode: 'denied', amountWei: '0', reason: 'unknown subscriber',
    })

    await expect(assertTopLevelTaskAccess('unknown', AGENT, 42)).rejects.toThrow('No access to Agent #7')
  })
})
