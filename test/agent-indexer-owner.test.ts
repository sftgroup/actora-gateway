// Actora Gateway — agent 所有权回写（修复「agent 转手后 DB owner 不更新」）。
//
// 背景：legacy IdentityRegistry 的 `getAgentOwner` 是注册时的快照（_agentOwner 只在
// register 写一次），索引器拿它做增量同步 → agents.owner 永远停在首任 owner；
// 同时 Transfer 轮询器无持久游标、且只在进程在线时收事件。这里锁定两处修正：
//   1. `readAgentOwnerOnChain` 一律以 ERC-721 `ownerOf` 为准；
//   2. `reconcileAgentOwners` 按行对账回写 owner，并只在 payout 仍是旧 owner 时跟随。
import { describe, it, expect, vi, beforeEach } from 'vitest'

const queryMock = vi.hoisted(() => vi.fn())
const contractState = vi.hoisted(() => ({ current: null as any }))

vi.mock('../src/lib/db', () => ({
  getPool: () => ({ query: queryMock }),
}))

vi.mock('../src/services/agent-spec', () => ({
  syncAgentSpecFromAgent: vi.fn(),
}))

vi.mock('../src/services/chain-config', () => ({
  MARKET_CHAINS: ['bsc'],
  CHAINS: {
    bsc: {
      identityRegistry: '0x8004A169FB4a3325136EB29fA0ceB6D2e539a432',
      subscriptionManager: '0x5a36150C5865B4dA16218724a1c5668561E4d981',
      agentWhitelist: [1, 2],
      identitySyncFromBlock: 0,
    },
  },
  getProvider: () => ({}),
  isCanonicalIdentity: () => true,
}))

vi.mock('ethers', async (importOriginal) => {
  const actual = await importOriginal<typeof import('ethers')>()
  class FakeContract {
    constructor() {
      return contractState.current
    }
  }
  return { ...actual, ethers: { ...actual.ethers, Contract: FakeContract } }
})

import { readAgentOwnerOnChain, reconcileAgentOwners } from '../src/services/agent-indexer'

const NEW_OWNER = '0x1234567890abcdef1234567890abcdef12345678'
const OLD_OWNER = '0xabcdef0123456789abcdef0123456789abcdef01'

beforeEach(() => {
  queryMock.mockReset()
  contractState.current = null
})

describe('readAgentOwnerOnChain', () => {
  it('legacy 注册表以 ownerOf 为准，不被 getAgentOwner 的铸造快照覆盖', async () => {
    const contract = {
      ownerOf: vi.fn().mockResolvedValue(NEW_OWNER),
      getAgentOwner: vi.fn().mockResolvedValue(OLD_OWNER),
    } as any

    await expect(readAgentOwnerOnChain(contract, 7, 'legacy')).resolves.toBe(NEW_OWNER)
    expect(contract.getAgentOwner).not.toHaveBeenCalled()
  })

  it('没有 ownerOf 时才回退 getAgentOwner', async () => {
    const contract = {
      ownerOf: vi.fn().mockRejectedValue(new Error('execution reverted')),
      getAgentOwner: vi.fn().mockResolvedValue(OLD_OWNER),
    } as any

    await expect(readAgentOwnerOnChain(contract, 7, 'legacy')).resolves.toBe(OLD_OWNER)
  })

  it('canonical 上 ownerOf revert → null（不猜 owner，也不误当零地址）', async () => {
    const contract = {
      ownerOf: vi.fn().mockRejectedValue(new Error('execution reverted')),
    } as any

    await expect(readAgentOwnerOnChain(contract, 7, 'standard')).resolves.toBeNull()
  })

  it('ownerOf 返回零地址视为未持有', async () => {
    const contract = {
      ownerOf: vi.fn().mockResolvedValue('0x0000000000000000000000000000000000000000'),
      getAgentOwner: vi.fn().mockResolvedValue(OLD_OWNER),
    } as any

    await expect(readAgentOwnerOnChain(contract, 7, 'standard')).resolves.toBeNull()
  })
})

describe('reconcileAgentOwners', () => {
  it('只回写 owner 不一致的行，并把「仍是旧 owner」的 payout 一起跟随', async () => {
    contractState.current = {
      totalAgents: vi.fn().mockRejectedValue(new Error('execution reverted')), // → standard
      ownerOf: vi.fn(async (id: number) => (id === 1 ? NEW_OWNER : OLD_OWNER)),
    }
    queryMock
      .mockResolvedValueOnce({
        rows: [
          { id: 1, owner: OLD_OWNER }, // 滞后：链上已是 NEW_OWNER
          { id: 2, owner: OLD_OWNER.toUpperCase().replace('0X', '0x') }, // 大小写不同但同一地址
        ],
      })
      .mockResolvedValueOnce({ rowCount: 1 })

    await expect(reconcileAgentOwners('bsc')).resolves.toEqual({ checked: 2, fixed: 1 })
    expect(queryMock).toHaveBeenCalledTimes(2)

    const [sql, params] = queryMock.mock.calls[1]
    expect(sql).toContain('UPDATE agents SET owner')
    expect(sql).toContain('LOWER(payout_address) = LOWER($2)')
    // $2 = 旧 owner（用于判断 payout 是否仍是默认值），$3 = 链上新 owner
    expect(params).toEqual(['bsc', OLD_OWNER, NEW_OWNER, 1])
  })

  it('链上读不到 owner（已销毁 / id 空间不一致）时保持原行不动', async () => {
    contractState.current = {
      totalAgents: vi.fn().mockRejectedValue(new Error('execution reverted')),
      ownerOf: vi.fn().mockRejectedValue(new Error('execution reverted')),
    }
    queryMock.mockResolvedValueOnce({ rows: [{ id: 1123065, owner: OLD_OWNER }] })

    await expect(reconcileAgentOwners('bsc')).resolves.toEqual({ checked: 1, fixed: 0 })
    expect(queryMock).toHaveBeenCalledTimes(1)
  })

  it('链未配置（SubscriptionManager 为零地址）时直接跳过', async () => {
    const chainConfig = await import('../src/services/chain-config')
    const saved = (chainConfig.CHAINS as any).bsc.subscriptionManager
    ;(chainConfig.CHAINS as any).bsc.subscriptionManager = '0x0000000000000000000000000000000000000000'
    try {
      await expect(reconcileAgentOwners('bsc')).resolves.toEqual({ checked: 0, fixed: 0 })
      expect(queryMock).not.toHaveBeenCalled()
    } finally {
      ;(chainConfig.CHAINS as any).bsc.subscriptionManager = saved
    }
  })
})
