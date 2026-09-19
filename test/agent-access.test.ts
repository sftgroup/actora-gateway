// Actora Gateway — 对话/A2A 访问边界（canAccessAgent）单元测试。
// 覆盖：链上归属放行、central 归属放行、直接订阅放行，
// 以及本轮新增的「EOA 未命中时按派生智能账户再查一次」
// （App 内 escrow 付款的 Deposited.user = 智能账户，订阅记在智能账户名下）。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const getAgentsByOwnerMock = vi.hoisted(() => vi.fn())
const queryMock = vi.hoisted(() => vi.fn())
const hasSubscriptionAccessMock = vi.hoisted(() => vi.fn())
const predictSmartAccountMock = vi.hoisted(() => vi.fn())

vi.mock('../src/services/chain-data-reader', () => ({
  chainDataReader: { getAgentsByOwner: getAgentsByOwnerMock },
  log: { info: vi.fn(), warn: vi.fn() },
}))

vi.mock('../src/lib/db', () => ({
  getPool: () => ({ query: queryMock }),
}))

vi.mock('../src/services/subscription-access', () => ({
  hasSubscriptionAccess: hasSubscriptionAccessMock,
}))

vi.mock('../src/services/aa-account', () => ({
  predictSmartAccount: predictSmartAccountMock,
}))

import { canAccessAgent } from '../src/services/agent-access'

const SA = '0x39d8a86772f6cd25526a0cc2e5a2971fdcdcf6d2'

beforeEach(() => {
  vi.clearAllMocks()
  getAgentsByOwnerMock.mockResolvedValue([])
  queryMock.mockResolvedValue({ rows: [] })
  hasSubscriptionAccessMock.mockResolvedValue(false)
  predictSmartAccountMock.mockResolvedValue(SA)
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('canAccessAgent', () => {
  it('放行：链上归属（不再查订阅、不派生智能账户）', async () => {
    getAgentsByOwnerMock.mockResolvedValue([7])

    expect(await canAccessAgent('0xAAA1', 7)).toBe(true)
    expect(hasSubscriptionAccessMock).not.toHaveBeenCalled()
    expect(predictSmartAccountMock).not.toHaveBeenCalled()
  })

  it('放行：central Agent 归属（agents 表命中）', async () => {
    queryMock.mockResolvedValue({ rows: [{ '?column?': 1 }] })

    expect(await canAccessAgent('0xAAA2', -1)).toBe(true)
    expect(hasSubscriptionAccessMock).not.toHaveBeenCalled()
  })

  it('放行：EOA 自身有订阅（无需派生）', async () => {
    hasSubscriptionAccessMock.mockResolvedValue(true)

    expect(await canAccessAgent('0xAAA3', 65)).toBe(true)
    expect(hasSubscriptionAccessMock).toHaveBeenCalledWith('0xaaa3', 65, 'oxachain')
    expect(predictSmartAccountMock).not.toHaveBeenCalled()
  })

  it('放行：EOA 自身无订阅，但派生智能账户有订阅', async () => {
    hasSubscriptionAccessMock.mockImplementation(async (sub: string) => sub === SA)

    expect(await canAccessAgent('0xAAA4', 65)).toBe(true)
    expect(predictSmartAccountMock).toHaveBeenCalledWith('0xaaa4')
    expect(hasSubscriptionAccessMock).toHaveBeenCalledWith(SA, 65, 'oxachain')
  })

  it('拒绝：EOA 与派生智能账户均无订阅', async () => {
    expect(await canAccessAgent('0xAAA5', 65)).toBe(false)
  })

  it('拒绝且不抛：派生不可用（未装配 AA 配置 / SDK 不可用）', async () => {
    predictSmartAccountMock.mockResolvedValue(null)

    expect(await canAccessAgent('0xAAA6', 65)).toBe(false)
    expect(hasSubscriptionAccessMock).toHaveBeenCalledTimes(1)
  })

  it('非 oxachain 链不派生（AA 栈只在 oxachain）', async () => {
    expect(await canAccessAgent('0xAAA7', 65, 'sepolia')).toBe(false)
    expect(predictSmartAccountMock).not.toHaveBeenCalled()
  })

  it('派生结果按 owner 缓存（同 owner 的第二个 Agent 不再派生）', async () => {
    expect(await canAccessAgent('0xAAA8', 65)).toBe(false)
    expect(await canAccessAgent('0xAAA8', 66)).toBe(false)
    expect(predictSmartAccountMock).toHaveBeenCalledTimes(1)
  })

  it('拒绝：unknown / 空订阅者', async () => {
    expect(await canAccessAgent('unknown', 65)).toBe(false)
    expect(await canAccessAgent('', 65)).toBe(false)
    expect(getAgentsByOwnerMock).not.toHaveBeenCalled()
  })
})
