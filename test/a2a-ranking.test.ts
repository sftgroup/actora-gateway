// ---------------------------------------------------------------------------
// P4.5 A2A 候选排序纯函数单测
// ---------------------------------------------------------------------------
// 规则：weight 降序 → settledCount 降序 → baseScore 降序 → agentId 升序。
// 读不到信誉时按 0 处理（调用方归一），不得抛错。
// ---------------------------------------------------------------------------

import { describe, it, expect } from 'vitest'
import { rankAgentsByPaymentReputation } from '../src/services/a2a-ranking'

function ids(ranked: ReturnType<typeof rankAgentsByPaymentReputation>): number[] {
  return ranked.map((r) => r.agentId)
}

describe('rankAgentsByPaymentReputation — 排序规则', () => {
  it('weight 降序优先', () => {
    const ranked = rankAgentsByPaymentReputation([
      { agentId: 1, weight: 1n * 10n ** 18n, settledCount: 99 },
      { agentId: 2, weight: 2n * 10n ** 18n, settledCount: 1 },
      { agentId: 3, weight: 0n, settledCount: 10 },
    ])
    expect(ids(ranked)).toEqual([2, 1, 3])
  })

  it('weight 相同 → settledCount 降序', () => {
    const w = 10n ** 18n
    const ranked = rankAgentsByPaymentReputation([
      { agentId: 1, weight: w, settledCount: 2 },
      { agentId: 2, weight: w, settledCount: 9 },
      { agentId: 3, weight: w, settledCount: 5 },
    ])
    expect(ids(ranked)).toEqual([2, 3, 1])
  })

  it('weight 与 settledCount 相同 → 现有规则 baseScore 降序兜底', () => {
    const w = 10n ** 18n
    const ranked = rankAgentsByPaymentReputation([
      { agentId: 1, weight: w, settledCount: 2, baseScore: 1 },
      { agentId: 2, weight: w, settledCount: 2, baseScore: 5 },
      { agentId: 3, weight: w, settledCount: 2, baseScore: 3 },
    ])
    expect(ids(ranked)).toEqual([2, 3, 1])
  })

  it('全部相同 → agentId 升序（确定性）', () => {
    const ranked = rankAgentsByPaymentReputation([
      { agentId: 9, weight: 0n, settledCount: 0 },
      { agentId: 3, weight: 0n, settledCount: 0 },
      { agentId: 7, weight: 0n, settledCount: 0 },
    ])
    expect(ids(ranked)).toEqual([3, 7, 9])
  })

  it('读不到信誉（null/undefined/非法字符串）按 0 处理，不抛错', () => {
    const ranked = rankAgentsByPaymentReputation([
      { agentId: 1, weight: null, settledCount: null },
      { agentId: 2, weight: undefined, settledCount: undefined },
      { agentId: 3, weight: 'not-a-number', settledCount: 'x' },
    ])
    expect(ids(ranked)).toEqual([1, 2, 3])
    for (const r of ranked) {
      expect(r.weight).toBe('0')
      expect(r.settledCount).toBe(0)
      expect(r.score).toBe(0)
    }
  })

  it('返回可解释字段：agentId / weight / settledCount / score / reason', () => {
    const [r] = rankAgentsByPaymentReputation([
      { agentId: 7, weight: 5n * 10n ** 17n, settledCount: 3n, baseScore: 2 },
    ])
    expect(r.agentId).toBe(7)
    expect(r.weight).toBe('500000000000000000')
    expect(r.settledCount).toBe(3)
    expect(r.score).toBe(0.5)
    expect(r.reason).toContain('weight=500000000000000000')
    expect(r.reason).toContain('settled=3')
    expect(r.reason).toContain('weight 降序')
  })

  it('score 截断到 0–1（weight 可累加超过 1e18）', () => {
    const [r] = rankAgentsByPaymentReputation([
      { agentId: 1, weight: 3n * 10n ** 18n, settledCount: 1 },
    ])
    expect(r.score).toBe(1)
  })

  it('保留原始候选对象（供调用方复用 AgentInfo）', () => {
    const agent = { agentId: 1, name: 'alice' }
    const [r] = rankAgentsByPaymentReputation([{ ...agent, weight: 1n, settledCount: 1 }])
    expect(r.agent.name).toBe('alice')
  })
})
