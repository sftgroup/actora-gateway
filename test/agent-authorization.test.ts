// Actora Gateway — 平台侧调用权（entitlements）+ 统一判权入口单元测试。
// 覆盖：授权查询/缓存/撤销、判权的 403 / 402 / 409 映射（409 = 收款地址未配置，
// 不得退化成 402）。
import { describe, it, expect, vi, beforeEach } from 'vitest'

const queryMock = vi.hoisted(() => vi.fn())
const resolveAgentAccessMock = vi.hoisted(() => vi.fn())
const canAccessAgentOrPayMock = vi.hoisted(() => vi.fn())

vi.mock('../src/lib/db', () => ({
  getPool: () => ({ query: queryMock }),
}))

vi.mock('../src/services/chain-data-reader', () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}))

vi.mock('../src/services/agent-access', () => ({
  resolveAgentAccess: resolveAgentAccessMock,
}))

vi.mock('../src/services/agent-access-pay', () => ({
  canAccessAgentOrPay: canAccessAgentOrPayMock,
}))

import {
  hasActiveEntitlement,
  grantEntitlement,
  revokeEntitlement,
  clearEntitlementCache,
} from '../src/services/entitlements'
import { authorizeAgentCall } from '../src/services/agent-authorization'

const SUB = '0xabc'
const AGENT = 9
const PAYMENT = { payTo: '0xpayee', priceWei: '1000' }

beforeEach(() => {
  vi.clearAllMocks()
  clearEntitlementCache()
  queryMock.mockResolvedValue({ rows: [], rowCount: 0 })
  resolveAgentAccessMock.mockResolvedValue({ chain: 'bsc', granted: false })
  canAccessAgentOrPayMock.mockResolvedValue({ allowed: false, mode: 'denied', amountWei: '0' })
})

describe('entitlements', () => {
  it('有活跃授权 → true（按 chain/agent/subject 查未撤销且未过期）', async () => {
    queryMock.mockResolvedValue({ rows: [{ '?column?': 1 }], rowCount: 1 })

    expect(await hasActiveEntitlement(SUB, AGENT, 'bsc')).toBe(true)
    expect(queryMock).toHaveBeenCalledWith(
      expect.stringContaining('FROM entitlements'),
      ['bsc', AGENT, SUB],
    )
  })

  it('无授权 → false，且 30s 缓存内不重复查库', async () => {
    expect(await hasActiveEntitlement(SUB, AGENT, 'bsc')).toBe(false)
    expect(await hasActiveEntitlement(SUB, AGENT, 'bsc')).toBe(false)
    expect(queryMock).toHaveBeenCalledTimes(1)
  })

  it('unknown / 空主体直接 false（不查库）', async () => {
    expect(await hasActiveEntitlement('', AGENT, 'bsc')).toBe(false)
    expect(await hasActiveEntitlement('unknown', AGENT, 'bsc')).toBe(false)
    expect(queryMock).not.toHaveBeenCalled()
  })

  it('发放授权：幂等 upsert（撤销行重新激活）+ 失效缓存', async () => {
    await hasActiveEntitlement(SUB, AGENT, 'central') // 写缓存

    await grantEntitlement({ agentId: AGENT, subject: '0xABC', source: 'central_plan', reference: 'sub-1' })

    expect(queryMock).toHaveBeenCalledWith(
      expect.stringContaining('ON CONFLICT (chain, agent_id, subject, source, reference)'),
      ['central', AGENT, SUB, 'central_plan', 'sub-1', null, null, '{}'],
    )
    // 缓存已清 → 下一次判定重新查库
    queryMock.mockClear()
    await hasActiveEntitlement(SUB, AGENT, 'central')
    expect(queryMock).toHaveBeenCalledTimes(1)
  })

  it('撤销授权：软删未撤销行并返回影响行数', async () => {
    queryMock.mockResolvedValue({ rows: [], rowCount: 2 })

    const n = await revokeEntitlement({ agentId: AGENT, subject: SUB, source: 'free_quota' })

    expect(n).toBe(2)
    expect(queryMock).toHaveBeenCalledWith(
      expect.stringContaining('SET revoked_at = NOW()'),
      ['central', AGENT, SUB, 'free_quota'],
    )
  })
})

describe('authorizeAgentCall', () => {
  it('已授权（owner/订阅/entitlement）→ 放行，不触发付费判定', async () => {
    resolveAgentAccessMock.mockResolvedValue({ chain: 'base', granted: true })

    const auth = await authorizeAgentCall(SUB, AGENT, { allowPay: true })

    expect(auth).toEqual({ allowed: true, chain: 'base' })
    expect(canAccessAgentOrPayMock).not.toHaveBeenCalled()
  })

  it('不允许按次付费（工单路径）→ 403 AGENT_ACCESS_DENIED', async () => {
    const auth = await authorizeAgentCall(SUB, AGENT, { allowPay: false })

    expect(auth.allowed).toBe(false)
    expect(auth.status).toBe(403)
    expect(auth.code).toBe('AGENT_ACCESS_DENIED')
    expect(canAccessAgentOrPayMock).not.toHaveBeenCalled()
  })

  it('未订阅 + 需要付款 → 402（透传 payment / spendCode / approvalId）', async () => {
    canAccessAgentOrPayMock.mockResolvedValue({
      allowed: false,
      mode: 'denied',
      amountWei: '0',
      insufficient: true,
      payment: PAYMENT,
      spendCode: 'APPROVAL_REQUIRED',
      reason: '超过审批阈值',
      approvalId: 12,
    })

    const auth = await authorizeAgentCall(SUB, AGENT, { allowPay: true })

    expect(auth.allowed).toBe(false)
    expect(auth.status).toBe(402)
    expect(auth.code).toBe('APPROVAL_REQUIRED')
    expect(auth.payment).toEqual(PAYMENT)
    expect(auth.approvalId).toBe(12)
  })

  it('收款地址未配置 → 409，且不得退化为 402', async () => {
    canAccessAgentOrPayMock.mockResolvedValue({
      allowed: false,
      mode: 'denied',
      amountWei: '0',
      spendCode: 'PAYOUT_NOT_CONFIGURED',
      reason: 'Agent #9 未配置收款地址（payout_address）',
    })

    const auth = await authorizeAgentCall(SUB, AGENT, { allowPay: true })

    expect(auth.allowed).toBe(false)
    expect(auth.status).toBe(409)
    expect(auth.code).toBe('PAYOUT_NOT_CONFIGURED')
    expect(auth.payment).toBeUndefined()
  })

  it('未订阅且无可用付费 rail → 403', async () => {
    canAccessAgentOrPayMock.mockResolvedValue({
      allowed: false, mode: 'denied', amountWei: '0', reason: 'unknown subscriber',
    })

    const auth = await authorizeAgentCall(SUB, AGENT, { allowPay: true })

    expect(auth.allowed).toBe(false)
    expect(auth.status).toBe(403)
    expect(auth.code).toBe('AGENT_ACCESS_DENIED')
  })

  it('显式链透传给 resolveAgentAccess（缺省则两参数调用）', async () => {
    resolveAgentAccessMock.mockResolvedValue({ chain: 'bsc', granted: true })

    await authorizeAgentCall(SUB, AGENT, { chain: 'bsc' })
    expect(resolveAgentAccessMock).toHaveBeenLastCalledWith(SUB, AGENT, 'bsc')

    await authorizeAgentCall(SUB, AGENT)
    expect(resolveAgentAccessMock).toHaveBeenLastCalledWith(SUB, AGENT)
  })
})
