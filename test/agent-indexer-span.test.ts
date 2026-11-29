// Actora Gateway — getLogs 跨度自适应（Base 上游 `Requested range is over limit of 100`）。
//
// 背景：Base 上游对单次 eth_getLogs 的区块跨度硬限 100，返回 -16412
// `Requested range is over limit of 100`。旧实现只认 `limit exceeded` 字样，
// 该错误被当成普通失败上抛 → 轮询器每轮退避到 300s，游标永远追不上链头。
import { describe, it, expect, vi } from 'vitest'

vi.mock('../src/lib/db', () => ({
  getPool: () => ({ query: vi.fn() }),
}))

vi.mock('../src/services/chain-config', () => ({
  MARKET_CHAINS: ['base'],
  CHAINS: {
    base: {
      identityRegistry: '0x8004A169FB4a3325136EB29fA0ceB6D2e539a432',
      subscriptionManager: '0x5a36150C5865B4dA16218724a1c5668561E4d981',
      agentWhitelist: [],
      identitySyncFromBlock: 0,
    },
  },
  getProvider: () => ({}),
  isCanonicalIdentity: () => true,
}))

vi.mock('../src/lib/instance', () => ({ isPrimaryInstance: () => true }))

vi.mock('../src/services/agent-spec', () => ({
  syncAgentSpecFromAgent: vi.fn(),
}))

import { nextSpanOnLimitError } from '../src/services/agent-indexer'

const BASE_RANGE_ERROR = new Error(
  'could not coalesce error (error={ "code": -16412, "message": "Requested range is over limit of 100", "upstreamStatus": 200 }, code=UNKNOWN_ERROR, version=6.17.0)'
)

describe('nextSpanOnLimitError', () => {
  it('按上游提示直接收敛到 100（而不是二分到 74）', () => {
    expect(nextSpanOnLimitError(BASE_RANGE_ERROR, 149)).toBe(100)
    expect(nextSpanOnLimitError(BASE_RANGE_ERROR, 2000)).toBe(100)
  })

  it('无上限提示时二分收敛', () => {
    expect(nextSpanOnLimitError(new Error('query limit exceeded'), 2000)).toBe(1000)
  })

  it('提示上限大于当前跨度时只退一格，保证仍有进展', () => {
    expect(nextSpanOnLimitError(new Error('Requested range is over limit of 500'), 149)).toBe(148)
  })

  it('速率限制不缩小跨度', () => {
    expect(nextSpanOnLimitError(new Error('rate limit exceeded'), 2000)).toBeNull()
    expect(nextSpanOnLimitError(new Error('RPM_EXHAUSTED'), 2000)).toBeNull()
  })

  it('已到最小跨度或非超限错误返回 null', () => {
    expect(nextSpanOnLimitError(BASE_RANGE_ERROR, 1)).toBeNull()
    expect(nextSpanOnLimitError(new Error('block range extends beyond current head block'), 149)).toBeNull()
  })
})
