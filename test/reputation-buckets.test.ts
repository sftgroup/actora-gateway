// ---------------------------------------------------------------------------
// 声誉三态（066）单测
// ---------------------------------------------------------------------------
// 覆盖：
//   · 三态只按样本量判定：0 → unobserved，19 → limited，20 → verified；
//   · 成功率无回执时为 null（不是 0）；
//   · 读路径无行 / 查询失败一律 unobserved（不返回 null、不显示 0 分）；
//   · 批量读取（市场列表）一次查询 + 缺失补齐；
//   · 全量重算按 UNNEST 批量 upsert，返回三态计数；
//   · 刷新器仅在主实例起 timer。
// chain-data-reader 只用来打日志，这里整体 mock，避免引入 viem / RPC 依赖。
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

const queryMock = vi.hoisted(() => vi.fn())

vi.mock('../src/lib/db', () => ({
  getPool: () => ({ query: queryMock }),
}))

vi.mock('../src/services/chain-data-reader', () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}))

import {
  VERIFIED_MIN_OBSERVATIONS,
  classifyReputation,
  getAgentReputation,
  listAgentReputations,
  observationCountOf,
  refreshReputationBuckets,
  startReputationBucketRefresher,
  stopReputationBucketRefresher,
  successRateOf,
} from '../src/services/reputation-buckets'

const zeroCounts = {
  receiptCount: 0,
  okCount: 0,
  errorCount: 0,
  settlementCount: 0,
  feedbackCount: 0,
}

function bucketRow(over: Record<string, unknown> = {}) {
  return {
    chain: 'bsc',
    agent_id: 7,
    state: 'limited',
    observation_count: 3,
    receipt_count: 2,
    ok_count: 2,
    error_count: 0,
    settlement_count: 1,
    feedback_count: 0,
    success_rate: '1.0000',
    avg_latency_ms: 120,
    last_activity_at: '2026-10-30T00:00:00.000Z',
    computed_at: '2026-10-30T00:05:00.000Z',
    ...over,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  queryMock.mockReset()
  queryMock.mockResolvedValue({ rows: [] })
})

afterEach(() => {
  stopReputationBucketRefresher()
  delete process.env.NODE_APP_INSTANCE
  vi.useRealTimers()
})

describe('classifyReputation — 三态只按样本量', () => {
  it('0 条观测 → unobserved（不是 0 分）', () => {
    expect(classifyReputation(zeroCounts)).toBe('unobserved')
  })

  it('1–19 条观测 → limited', () => {
    expect(classifyReputation({ ...zeroCounts, receiptCount: 1 })).toBe('limited')
    expect(classifyReputation({ ...zeroCounts, feedbackCount: 19 })).toBe('limited')
  })

  it('20 条观测 → verified', () => {
    expect(classifyReputation({ ...zeroCounts, receiptCount: VERIFIED_MIN_OBSERVATIONS })).toBe('verified')
  })

  it('三种观测来源相加后再判定', () => {
    expect(
      classifyReputation({ ...zeroCounts, receiptCount: 10, settlementCount: 5, feedbackCount: 5 }),
    ).toBe('verified')
  })
})

describe('observationCountOf / successRateOf', () => {
  it('观测数 = 回执 + 结算 + 评价', () => {
    expect(observationCountOf({ ...zeroCounts, receiptCount: 2, settlementCount: 3, feedbackCount: 4 })).toBe(9)
  })

  it('无回执时成功率为 null（不是 0）', () => {
    expect(successRateOf({ ...zeroCounts, settlementCount: 5 })).toBeNull()
  })

  it('成功率按回执计数并保留 4 位', () => {
    expect(successRateOf({ ...zeroCounts, receiptCount: 3, okCount: 2, errorCount: 1 })).toBe(0.6667)
  })
})

describe('getAgentReputation', () => {
  it('命中行 → 映射字段', async () => {
    queryMock.mockResolvedValue({ rows: [bucketRow()] })

    const rep = await getAgentReputation('bsc', 7)

    expect(queryMock).toHaveBeenCalledTimes(1)
    expect(rep).toMatchObject({
      chain: 'bsc',
      agentId: 7,
      state: 'limited',
      observationCount: 3,
      receiptCount: 2,
      settlementCount: 1,
      successRate: 1,
      avgLatencyMs: 120,
      lastActivityAt: '2026-10-30T00:00:00.000Z',
    })
  })

  it('无行 → unobserved，successRate 为 null', async () => {
    const rep = await getAgentReputation('central', -2)

    expect(rep.state).toBe('unobserved')
    expect(rep.observationCount).toBe(0)
    expect(rep.successRate).toBeNull()
    expect(rep.lastActivityAt).toBeNull()
  })

  it('查询失败（未跑迁移）→ unobserved，不抛出', async () => {
    queryMock.mockRejectedValue(new Error('relation "agent_reputation_buckets" does not exist'))

    const rep = await getAgentReputation('bsc', 7)

    expect(rep.state).toBe('unobserved')
    expect(rep.chain).toBe('bsc')
  })
})

describe('listAgentReputations — 市场列表批量读取', () => {
  it('空列表不查库', async () => {
    const out = await listAgentReputations([])

    expect(out.size).toBe(0)
    expect(queryMock).not.toHaveBeenCalled()
  })

  it('一次查询，缺失条目补 unobserved', async () => {
    queryMock.mockResolvedValue({ rows: [bucketRow({ agent_id: 7, state: 'verified', observation_count: 25 })] })

    const out = await listAgentReputations([
      { chain: 'bsc', agentId: 7 },
      { chain: 'bsc', agentId: 8 },
    ])

    expect(queryMock).toHaveBeenCalledTimes(1)
    const [sql, params] = queryMock.mock.calls[0]
    expect(String(sql)).toContain('UNNEST')
    expect(params).toEqual([['bsc', 'bsc'], [7, 8]])
    expect(out.get('bsc:7')?.state).toBe('verified')
    expect(out.get('bsc:8')?.state).toBe('unobserved')
  })

  it('查询失败 → 全部 unobserved，不抛出', async () => {
    queryMock.mockRejectedValue(new Error('boom'))

    const out = await listAgentReputations([{ chain: 'central', agentId: -1 }])

    expect(out.get('central:-1')?.state).toBe('unobserved')
  })
})

describe('refreshReputationBuckets', () => {
  it('无观测 → 不写库，返回全 0', async () => {
    const result = await refreshReputationBuckets()

    expect(queryMock).toHaveBeenCalledTimes(1)
    expect(result).toEqual({ total: 0, verified: 0, limited: 0 })
  })

  it('按行批量 upsert，并统计三态', async () => {
    queryMock.mockResolvedValueOnce({
      rows: [
        {
          chain: 'bsc',
          agent_id: 7,
          receipt_count: 2,
          ok_count: 1,
          error_count: 1,
          settlement_count: 0,
          feedback_count: 0,
          avg_latency_ms: 90,
          last_activity_at: new Date('2026-10-30T00:00:00.000Z'),
        },
        {
          chain: 'central',
          agent_id: -1,
          receipt_count: 20,
          ok_count: 20,
          error_count: 0,
          settlement_count: 0,
          feedback_count: 0,
          avg_latency_ms: 40,
          last_activity_at: null,
        },
      ],
    })
    queryMock.mockResolvedValueOnce({ rows: [] })

    const result = await refreshReputationBuckets()

    expect(queryMock).toHaveBeenCalledTimes(2)
    const [sql, params] = queryMock.mock.calls[1]
    expect(String(sql)).toContain('ON CONFLICT (chain, agent_id) DO UPDATE')
    const [
      chains, agentIds, states, observations, receiptCounts, okCounts, errorCounts,
      settlementCounts, feedbackCounts, successRates, latencies, lastActivities,
    ] = params as unknown[][]
    expect(chains).toEqual(['bsc', 'central'])
    expect(agentIds).toEqual([7, -1])
    expect(states).toEqual(['limited', 'verified'])
    expect(observations).toEqual([2, 20])
    expect(receiptCounts).toEqual([2, 20])
    expect(okCounts).toEqual([1, 20])
    expect(errorCounts).toEqual([1, 0])
    expect(settlementCounts).toEqual([0, 0])
    expect(feedbackCounts).toEqual([0, 0])
    expect(successRates).toEqual([0.5, 1])
    expect(latencies).toEqual([90, 40])
    expect(lastActivities).toEqual(['2026-10-30T00:00:00.000Z', null])
    expect(result).toEqual({ total: 2, verified: 1, limited: 1 })
  })
})

describe('startReputationBucketRefresher', () => {
  it('非主实例不启动', () => {
    process.env.NODE_APP_INSTANCE = '1'
    vi.useFakeTimers()

    startReputationBucketRefresher()
    vi.advanceTimersByTime(5 * 60_000)

    expect(queryMock).not.toHaveBeenCalled()
  })

  it('主实例每 5 分钟重算一次', async () => {
    vi.useFakeTimers()

    startReputationBucketRefresher()
    await vi.advanceTimersByTimeAsync(5 * 60_000)

    expect(queryMock).toHaveBeenCalledTimes(1)
    expect(String(queryMock.mock.calls[0][0])).toContain('FROM receipts')
  })
})
