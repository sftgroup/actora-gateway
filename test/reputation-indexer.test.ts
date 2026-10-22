// ---------------------------------------------------------------------------
// 官方信誉事件索引器单测
// ---------------------------------------------------------------------------
// 覆盖：
//   · NewFeedback → upsert（同一 tx/log 幂等，SQL 使用 ON CONFLICT）
//   · FeedbackRevoked → 对应三元组 revoked=TRUE
//   · 游标按下轮起点推进（每轮最多 5000 块）
//   · 无游标 + reputationSyncFromBlock=0 → 以最新块为起点
//   · 白名单快照同日跳过 / version=max+1
// 链上读取集中在 services/reputation-chain.ts（整体 mock），DB 用 getPool mock。
// ---------------------------------------------------------------------------

import { describe, it, expect, vi, beforeEach } from 'vitest'

const dbMocks = vi.hoisted(() => ({ query: vi.fn() }))
vi.mock('../src/lib/db', () => ({
  getPool: () => ({ query: dbMocks.query }),
}))

const chainMocks = vi.hoisted(() => ({
  getLatestReputationBlock: vi.fn(),
  getNewFeedbackLogs: vi.fn(),
  getFeedbackRevokedLogs: vi.fn(),
  oracleAddressFor: vi.fn(),
  reputationSyncFromBlockFor: vi.fn(),
}))
vi.mock('../src/services/reputation-chain', () => ({
  getLatestReputationBlock: chainMocks.getLatestReputationBlock,
  getNewFeedbackLogs: chainMocks.getNewFeedbackLogs,
  getFeedbackRevokedLogs: chainMocks.getFeedbackRevokedLogs,
  oracleAddressFor: chainMocks.oracleAddressFor,
  reputationSyncFromBlockFor: chainMocks.reputationSyncFromBlockFor,
}))

import { refreshWhitelistSnapshot, runReputationIndexerOnce } from '../src/services/reputation-indexer'

const ORACLE = '0x00000000000000000000000000000000000000a1'
const PAYER = '0x00000000000000000000000000000000000000b2'

const newLog = {
  agentId: 12,
  clientAddress: PAYER,
  feedbackIndex: 1,
  value: '85',
  valueDecimals: 0,
  tag1: 'user-rating',
  tag2: '',
  endpoint: '',
  feedbackUri: '',
  feedbackHash: '0x',
  blockNumber: 105,
  txHash: '0x' + '11'.repeat(32),
  logIndex: 2,
}

const revokedLog = {
  agentId: 12,
  clientAddress: PAYER,
  feedbackIndex: 1,
  blockNumber: 110,
  txHash: '0x' + '22'.repeat(32),
  logIndex: 0,
}

interface DbOpts {
  cursor?: number | null
  sameDaySnapshot?: boolean
  settlementClients?: string[]
  snapshotVersion?: number
}

function setupDb(opts: DbOpts = {}) {
  const cursor = opts.cursor === undefined ? 100 : opts.cursor
  dbMocks.query.mockImplementation(async (sql: string, params?: unknown[]) => {
    if (sql.includes('SELECT last_block FROM indexer_cursors')) {
      return { rows: cursor === null ? [] : [{ last_block: cursor }] }
    }
    if (sql.includes('INSERT INTO reputation_feedback')) return { rows: [], rowCount: 1 }
    if (sql.includes('UPDATE reputation_feedback')) return { rows: [], rowCount: 1 }
    if (sql.includes('INSERT INTO indexer_cursors')) return { rows: [], rowCount: 1 }
    if (sql.includes('SELECT id FROM reputation_whitelist_snapshots')) {
      return { rows: opts.sameDaySnapshot ? [{ id: 1 }] : [] }
    }
    if (sql.includes('SELECT DISTINCT LOWER(client_address)')) {
      return { rows: (opts.settlementClients ?? [PAYER]).map((c) => ({ client: c })) }
    }
    if (sql.includes('INSERT INTO reputation_whitelist_snapshots')) {
      return { rows: [{ version: opts.snapshotVersion ?? 4 }], rowCount: 1 }
    }
    throw new Error(`unexpected SQL: ${sql.slice(0, 80)} params=${JSON.stringify(params)}`)
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  chainMocks.getLatestReputationBlock.mockResolvedValue(120)
  chainMocks.getNewFeedbackLogs.mockResolvedValue([newLog])
  chainMocks.getFeedbackRevokedLogs.mockResolvedValue([])
  chainMocks.oracleAddressFor.mockReturnValue(ORACLE)
  chainMocks.reputationSyncFromBlockFor.mockReturnValue(0)
})

describe('runReputationIndexerOnce', () => {
  it('NewFeedback 落库使用 ON CONFLICT(chain,tx_hash,log_index)（幂等）', async () => {
    setupDb({ cursor: 100 })
    const r = await runReputationIndexerOnce('bsc')

    expect(r).toMatchObject({ chain: 'bsc', fromBlock: 101, toBlock: 120, inserted: 1, revoked: 0 })
    expect(chainMocks.getNewFeedbackLogs).toHaveBeenCalledWith('bsc', 101, 120)

    const insert = dbMocks.query.mock.calls.find((c) => String(c[0]).includes('INSERT INTO reputation_feedback'))
    expect(insert).toBeTruthy()
    expect(String(insert![0])).toContain('ON CONFLICT (chain, tx_hash, log_index) DO UPDATE')
    // 参数顺序：chain, agent_id, client, feedback_index, value, decimals, tag1, tag2, endpoint, uri, hash, block, tx, log
    expect(insert![1]).toEqual([
      'bsc', 12, PAYER, 1, '85', 0, 'user-rating', '', '', '', '0x', 105, newLog.txHash, 2,
    ])
  })

  it('同一批次重复日志仍走 upsert（DB 主键保证不重复计数）', async () => {
    setupDb({ cursor: 100 })
    chainMocks.getNewFeedbackLogs.mockResolvedValue([newLog, newLog])

    const r = await runReputationIndexerOnce('bsc')
    expect(r.inserted).toBe(2)

    const inserts = dbMocks.query.mock.calls.filter((c) => String(c[0]).includes('INSERT INTO reputation_feedback'))
    expect(inserts).toHaveLength(2)
    for (const [, params] of inserts) {
      // 完全相同主键键值 → 第二次由 ON CONFLICT 更新同一行，不会产生新行
      expect((params as unknown[])[12]).toBe(newLog.txHash)
      expect((params as unknown[])[13]).toBe(newLog.logIndex)
    }
  })

  it('FeedbackRevoked 按 (chain, agent_id, client, feedback_index) 置 revoked', async () => {
    setupDb({ cursor: 100 })
    chainMocks.getFeedbackRevokedLogs.mockResolvedValue([revokedLog])

    const r = await runReputationIndexerOnce('bsc')
    expect(r.revoked).toBe(1)

    const update = dbMocks.query.mock.calls.find((c) => String(c[0]).includes('UPDATE reputation_feedback'))
    expect(update).toBeTruthy()
    expect(String(update![0])).toContain('SET revoked = TRUE')
    expect(update![1]).toEqual(['bsc', 12, PAYER, 1])
  })

  it('游标推进到本轮 toBlock（最多 5000 块）', async () => {
    setupDb({ cursor: 100 })
    await runReputationIndexerOnce('bsc')

    const cursorWrite = dbMocks.query.mock.calls.find((c) => String(c[0]).includes('INSERT INTO indexer_cursors'))
    expect(cursorWrite).toBeTruthy()
    expect(cursorWrite![1]).toEqual(['reputation-feedback', 'bsc', 120])
  })

  it('每轮最多扫 5000 块：from=1000、latest=9000 → to=5999', async () => {
    setupDb({ cursor: 999 })
    chainMocks.getLatestReputationBlock.mockResolvedValue(9000)

    const r = await runReputationIndexerOnce('bsc')
    expect(r.fromBlock).toBe(1000)
    expect(r.toBlock).toBe(5999)
    expect(chainMocks.getNewFeedbackLogs).toHaveBeenCalledWith('bsc', 1000, 5999)
  })

  it('无游标且 syncFromBlock=0 → 以最新块为起点（不扫 genesis）', async () => {
    setupDb({ cursor: null })
    const r = await runReputationIndexerOnce('bsc')

    expect(r.fromBlock).toBe(120)
    expect(chainMocks.getNewFeedbackLogs).toHaveBeenCalledWith('bsc', 120, 120)
    expect(chainMocks.reputationSyncFromBlockFor).toHaveBeenCalledWith('bsc')
  })

  it('无游标且 syncFromBlock>0 → 从配置块开始', async () => {
    setupDb({ cursor: null })
    chainMocks.reputationSyncFromBlockFor.mockReturnValue(88)
    const r = await runReputationIndexerOnce('bsc')
    expect(r.fromBlock).toBe(88)
  })

  it('已追平最新块 → 不查询日志、不写游标', async () => {
    setupDb({ cursor: 120 })
    const r = await runReputationIndexerOnce('bsc')

    expect(r.upToDate).toBe(true)
    expect(chainMocks.getNewFeedbackLogs).not.toHaveBeenCalled()
    expect(dbMocks.query.mock.calls.some((c) => String(c[0]).includes('INSERT INTO indexer_cursors'))).toBe(false)
  })
})

describe('refreshWhitelistSnapshot', () => {
  it('同日已有快照 → 跳过，不重复写', async () => {
    setupDb({ sameDaySnapshot: true })
    const r = await refreshWhitelistSnapshot('bsc')

    expect(r).toEqual({ chain: 'bsc', skipped: true, version: null, clients: [] })
    expect(dbMocks.query.mock.calls.some((c) => String(c[0]).includes('INSERT INTO reputation_whitelist_snapshots'))).toBe(false)
  })

  it('可信 clients = Oracle ∪ payment-settlement 付款方，version=max+1', async () => {
    setupDb({ sameDaySnapshot: false, settlementClients: [PAYER], snapshotVersion: 4 })
    const r = await refreshWhitelistSnapshot('bsc')

    expect(r.skipped).toBe(false)
    expect(r.version).toBe(4)
    expect(r.clients).toEqual([ORACLE, PAYER])

    const insert = dbMocks.query.mock.calls.find((c) => String(c[0]).includes('INSERT INTO reputation_whitelist_snapshots'))
    expect(insert).toBeTruthy()
    expect(String(insert![0])).toContain('COALESCE(MAX(version), 0) + 1')
    expect(JSON.parse(String((insert![1] as unknown[])[1]))).toEqual([ORACLE, PAYER])
  })
})
