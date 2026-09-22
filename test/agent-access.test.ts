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

import { canAccessAgent, resolveAgentAccess } from '../src/services/agent-access'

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

describe('canAccessAgent — 缺省链按 agents 表解析（多链）', () => {
  const chainQueries = () =>
    queryMock.mock.calls.filter((c) => String(c[0]).includes('SELECT chain FROM agents')).length

  /** 只让「链解析」查询返回 chain（其余返回空）；显式重置实现，避免上一用例泄漏。 */
  const mockChain = (chain: string | null) =>
    queryMock.mockImplementation(async (sql: string) =>
      String(sql).includes('SELECT chain FROM agents') ? { rows: chain ? [{ chain }] : [] } : { rows: [] }
    )

  it('BSC 的 agent 用 bsc 判权，不再被当成 oxachain', async () => {
    mockChain('bsc')

    expect(await canAccessAgent('0xBBB1', 2)).toBe(false)
    expect(getAgentsByOwnerMock).toHaveBeenCalledWith('bsc', '0xbbb1')
    expect(hasSubscriptionAccessMock).toHaveBeenCalledWith('0xbbb1', 2, 'bsc')
  })

  it('Base 的 agent 同样按 base 判权（非 oxachain 不派生智能账户）', async () => {
    mockChain('base')

    expect(await canAccessAgent('0xBBB9', 1)).toBe(false)
    expect(getAgentsByOwnerMock).toHaveBeenCalledWith('base', '0xbbb9')
    expect(predictSmartAccountMock).not.toHaveBeenCalled()
  })

  it('链解析结果按 agentId 缓存（同 agentId 不同订阅者只查一次表）', async () => {
    mockChain('bsc')

    await canAccessAgent('0xBBB2', 77)
    await canAccessAgent('0xBBB7', 77)

    expect(chainQueries()).toBe(1)
  })

  it('解析不到所属链时回退 oxachain（旧行为）', async () => {
    mockChain(null)

    expect(await canAccessAgent('0xBBB3', 88)).toBe(false)
    expect(hasSubscriptionAccessMock).toHaveBeenCalledWith('0xbbb3', 88, 'oxachain')
  })

  it('显式传 chain 时不查表', async () => {
    mockChain('bsc')

    expect(await canAccessAgent('0xBBB4', 89, 'bsc')).toBe(false)
    expect(queryMock).not.toHaveBeenCalled()
  })

  it('中心化 agent（负 ID）不查链，走 agents 表归属判定', async () => {
    queryMock.mockResolvedValue({ rows: [{ '?column?': 1 }] })

    expect(await canAccessAgent('0xBBB5', -3)).toBe(true)
    expect(chainQueries()).toBe(0)
  })
})

describe('resolveAgentAccess — 同 ID 跨链冲突时选中调用方有权的那条链', () => {
  /** agents 表返回该 agentId 存在的候选链（真实 SQL 已按 CHAIN_PRIORITY 排序）。 */
  const mockChains = (chains: string[]) =>
    queryMock.mockImplementation(async (sql: string) =>
      String(sql).includes('SELECT chain FROM agents') ? { rows: chains.map((chain) => ({ chain })) } : { rows: [] }
    )

  it('oxachain 同名 ID 无权、bsc 有权 ⇒ 返回 bsc（不静默取 oxachain）', async () => {
    mockChains(['oxachain', 'bsc'])
    getAgentsByOwnerMock.mockResolvedValue([])
    hasSubscriptionAccessMock.mockImplementation(async (_sub, _id, chain) => chain === 'bsc')

    expect(await resolveAgentAccess('0xCCC1', 201)).toEqual({ chain: 'bsc', granted: true })
    expect(getAgentsByOwnerMock).toHaveBeenCalledWith('oxachain', '0xccc1')
    expect(getAgentsByOwnerMock).toHaveBeenCalledWith('bsc', '0xccc1')
  })

  it('两链都有权时按优先序取 oxachain', async () => {
    mockChains(['oxachain', 'bsc'])
    getAgentsByOwnerMock.mockResolvedValue([202])

    expect(await resolveAgentAccess('0xCCC2', 202)).toEqual({ chain: 'oxachain', granted: true })
  })

  it('两链都无权时返回优先序首条候选链（判权与取上下文保持同链）', async () => {
    mockChains(['oxachain', 'bsc'])

    expect(await resolveAgentAccess('0xCCC3', 203)).toEqual({ chain: 'oxachain', granted: false })
  })

  it('逐条判定候选链直到命中（bsc 无权、base 有权）', async () => {
    mockChains(['bsc', 'base'])
    hasSubscriptionAccessMock.mockImplementation(async (_sub, _id, chain) => chain === 'base')

    expect(await resolveAgentAccess('0xCCC4', 204)).toEqual({ chain: 'base', granted: true })
  })

  it('显式传 chain 时只判该链，不做候选遍历', async () => {
    mockChains(['oxachain', 'bsc'])

    expect(await resolveAgentAccess('0xCCC5', 205, 'base')).toEqual({ chain: 'base', granted: false })
    expect(getAgentsByOwnerMock).toHaveBeenCalledTimes(1)
    expect(getAgentsByOwnerMock).toHaveBeenCalledWith('base', '0xccc5')
  })
})
