// ---------------------------------------------------------------------------
// 信誉透镜（reputation-lens/v1）单测
// ---------------------------------------------------------------------------
// 覆盖口径 A 的关键规则：
//   · 无数据 → composite=null / confidence='none'
//   · 样本量分级 1–4 low / 5–19 medium / ≥20 high
//   · 0.7×客观 + 0.3×主观
//   · revoked 行、白名单外 client 不计入
// 链上读取集中在 services/reputation-chain.ts，这里整体 mock，绝不触网。
// ---------------------------------------------------------------------------

import { describe, it, expect, vi, beforeEach } from 'vitest'

const dbMocks = vi.hoisted(() => ({ query: vi.fn() }))
vi.mock('../src/lib/db', () => ({
  getPool: () => ({ query: dbMocks.query }),
}))

const chainMocks = vi.hoisted(() => ({
  oracleAddressFor: vi.fn(),
  readOracleReputation: vi.fn(),
}))
vi.mock('../src/services/reputation-chain', () => ({
  oracleAddressFor: chainMocks.oracleAddressFor,
  readOracleReputation: chainMocks.readOracleReputation,
}))

import { buildReputationLens, confidenceFor } from '../src/services/reputation-lens'

const ORACLE = '0x00000000000000000000000000000000000000a1'
const PAYER = '0x00000000000000000000000000000000000000b2'
const OUTSIDER = '0x00000000000000000000000000000000000000c3'

interface FeedbackRow {
  client_address: string
  value: string | number
  value_decimals: number
  revoked?: boolean
}

/** 配置 DB 两条查询：最新白名单快照 + feedback 行。 */
function setupDb(opts: { version?: number | null; clients?: string[]; rows?: FeedbackRow[] } = {}) {
  const version = opts.version === undefined ? 7 : opts.version
  const clients = opts.clients ?? [ORACLE, PAYER]
  const rows = opts.rows ?? []

  dbMocks.query.mockImplementation(async (sql: string) => {
    if (sql.includes('reputation_whitelist_snapshots')) {
      return { rows: version === null ? [] : [{ version, clients }] }
    }
    if (sql.includes('reputation_feedback')) {
      return { rows }
    }
    return { rows: [] }
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  chainMocks.oracleAddressFor.mockReturnValue(ORACLE)
  chainMocks.readOracleReputation.mockResolvedValue(null)
})

describe('confidence 分级', () => {
  it('0 → none；1–4 → low；5–19 → medium；≥20 → high', () => {
    expect(confidenceFor(0)).toBe('none')
    expect(confidenceFor(1)).toBe('low')
    expect(confidenceFor(4)).toBe('low')
    expect(confidenceFor(5)).toBe('medium')
    expect(confidenceFor(19)).toBe('medium')
    expect(confidenceFor(20)).toBe('high')
  })
})

describe('buildReputationLens — 数据不足', () => {
  it('两侧都无数据 → composite=null、confidence=none，仍返回白名单版本', async () => {
    setupDb({ rows: [] })
    const lens = await buildReputationLens('bsc', 12)

    expect(lens).toMatchObject({
      chain: 'bsc',
      agentId: 12,
      objective: { value: null, sampleCount: 0, source: 'oracle' },
      subjective: { value: null, sampleCount: 0 },
      composite: null,
      confidence: 'none',
      whitelistVersion: 7,
      oracleAvailable: true,
    })
    expect(typeof lens.updatedAt).toBe('string')
  })

  it('没有任何白名单快照 → subjective 无数据、whitelistVersion=null', async () => {
    setupDb({ version: null, rows: [{ client_address: PAYER, value: 80, value_decimals: 0 }] })
    const lens = await buildReputationLens('bsc', 12)

    expect(lens.whitelistVersion).toBeNull()
    expect(lens.subjective).toEqual({ value: null, sampleCount: 0 })
    expect(lens.composite).toBeNull()
    expect(lens.confidence).toBe('none')
  })
})

describe('buildReputationLens — 样本量分级', () => {
  it.each([
    [1, 'low'],
    [4, 'low'],
    [5, 'medium'],
    [19, 'medium'],
    [20, 'high'],
  ])('%i 条主观反馈 → %s', async (n, expected) => {
    setupDb({ rows: Array.from({ length: n }, () => ({ client_address: PAYER, value: 80, value_decimals: 0 })) })
    const lens = await buildReputationLens('bsc', 12)

    expect(lens.subjective.sampleCount).toBe(n)
    expect(lens.subjective.value).toBe(0.8)
    expect(lens.composite).toBe(0.8)
    expect(lens.confidence).toBe(expected)
  })
})

describe('buildReputationLens — 加权与过滤', () => {
  it('0.7×objective + 0.3×subjective（具体数值）', async () => {
    chainMocks.readOracleReputation.mockResolvedValue({ weight: 10n ** 18n, settledCount: 2n })
    setupDb({
      rows: [
        { client_address: PAYER, value: 80, value_decimals: 0 },
        { client_address: PAYER, value: 90, value_decimals: 0 },
      ],
    })

    const lens = await buildReputationLens('bsc', 12)

    expect(lens.objective).toEqual({ value: 1, sampleCount: 2, source: 'oracle' })
    expect(lens.subjective).toEqual({ value: 0.85, sampleCount: 2 })
    // 0.7×1 + 0.3×0.85 = 0.955
    expect(lens.composite).toBe(0.955)
    expect(lens.confidence).toBe('low')
  })

  it('客观分按 weight/1e18 归一（WAD）；settledCount=0 视为无数据', async () => {
    chainMocks.readOracleReputation.mockResolvedValue({ weight: 5n * 10n ** 17n, settledCount: 3n })
    setupDb({ rows: [] })
    const lens = await buildReputationLens('base', 3)
    expect(lens.objective.value).toBe(0.5)
    expect(lens.composite).toBe(0.5)
    expect(lens.confidence).toBe('low')

    chainMocks.readOracleReputation.mockResolvedValue({ weight: 0n, settledCount: 0n })
    const empty = await buildReputationLens('base', 3)
    expect(empty.objective.value).toBeNull()
    expect(empty.composite).toBeNull()
  })

  it('revoked 行不计入', async () => {
    setupDb({
      rows: [
        { client_address: PAYER, value: 80, value_decimals: 0 },
        { client_address: PAYER, value: 100, value_decimals: 0, revoked: true },
      ],
    })
    const lens = await buildReputationLens('bsc', 12)
    expect(lens.subjective).toEqual({ value: 0.8, sampleCount: 1 })
  })

  it('白名单外 client 不计入', async () => {
    setupDb({
      rows: [
        { client_address: PAYER, value: 70, value_decimals: 0 },
        { client_address: OUTSIDER, value: 100, value_decimals: 0 },
      ],
    })
    const lens = await buildReputationLens('bsc', 12)
    expect(lens.subjective).toEqual({ value: 0.7, sampleCount: 1 })
  })

  it('valueDecimals 按 10^decimals 归一（18 位定点）', async () => {
    setupDb({ rows: [{ client_address: PAYER, value: '85000000000000000000', value_decimals: 18 }] })
    const lens = await buildReputationLens('bsc', 12)
    expect(lens.subjective.value).toBe(0.85)
    expect(lens.subjective.sampleCount).toBe(1)
  })
})
