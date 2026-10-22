// ---------------------------------------------------------------------------
// P4.3 reputation-mirror 单测
// ---------------------------------------------------------------------------
// 验收口径：镜像必须由 **Oracle 合约** 发出 `mirrorToRegistry(agentId)`
// （合约内部 scaled = weight / WAD、decimals=0、tag1='payment-settlement'，
//  client 即 Oracle 地址）。平台 writer 只负责发交易。
// 去重：同一 agent 的 (weight, settledCount) 未变化 → 不重复写。
// ---------------------------------------------------------------------------

import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { Hex } from 'viem'

const ORACLE = vi.hoisted(() => '0x00000000000000000000000000000000000000a1')
const REF = 'settle-ref-001'
const TX = `0x${'cd'.repeat(32)}` as Hex

const queryMock = vi.hoisted(() => vi.fn())
const writeContractMock = vi.hoisted(() => vi.fn())
const readOracleMock = vi.hoisted(() => vi.fn())
const logMock = vi.hoisted(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }))

vi.mock('../src/lib/db', () => ({
  getPool: () => ({ query: queryMock }),
}))

vi.mock('../src/config', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/config')>()
  return {
    config: { ...actual.config, settlementWriterPrivateKey: `0x${'11'.repeat(32)}` },
  }
})

vi.mock('../src/services/chain-config', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/services/chain-config')>()
  return {
    ...actual,
    CHAINS: {
      ...actual.CHAINS,
      bsc: { ...actual.CHAINS.bsc, paymentReputationOracle: ORACLE },
    },
    rpcTransport: () => ({}),
  }
})

vi.mock('../src/services/reputation-chain', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/services/reputation-chain')>()
  return {
    ...actual,
    oracleAddressFor: () => ORACLE,
    readOracleReputation: readOracleMock,
  }
})

vi.mock('../src/services/chain-data-reader', () => ({ log: logMock }))

vi.mock('viem', async (importOriginal) => {
  const actual = await importOriginal<typeof import('viem')>()
  return {
    ...actual,
    createWalletClient: () => ({ writeContract: writeContractMock }),
  }
})

import { config } from '../src/config'
import { mirrorSubmission, runReputationMirrorPass } from '../src/services/reputation-mirror'

const updates: Array<{ sql: string; params: unknown[] }> = []
const writes: Array<{ sql: string; params: unknown[] }> = []

function setupDb(
  rows: Array<{ chain: string; agent_id: number; reference: string }> = [],
  mirrored: Record<number, { weight: string; settled_count: string }> = {},
) {
  queryMock.mockImplementation(async (sql: string, params?: unknown[]) => {
    if (sql.includes('UPDATE reputation_submissions')) {
      updates.push({ sql, params: params ?? [] })
      return { rows: [] }
    }
    if (sql.includes('INSERT INTO reputation_mirrors')) {
      writes.push({ sql, params: params ?? [] })
      return { rows: [] }
    }
    if (sql.includes('FROM reputation_mirrors')) {
      const agentId = Number((params ?? [])[1])
      const row = mirrored[agentId]
      return { rows: row ? [row] : [] }
    }
    if (sql.includes('FROM reputation_submissions')) return { rows }
    return { rows: [] }
  })
}

beforeEach(() => {
  queryMock.mockReset()
  writeContractMock.mockReset()
  readOracleMock.mockReset()
  updates.length = 0
  writes.length = 0
  ;(config as any).settlementWriterPrivateKey = `0x${'11'.repeat(32)}`
  writeContractMock.mockResolvedValue(TX)
})

describe('P4.3 mirrorSubmission', () => {
  it('正常镜像：调用 Oracle.mirrorToRegistry(agentId)（client 即 Oracle）', async () => {
    readOracleMock.mockResolvedValue({ weight: 2500000000000000000n, settledCount: 3n })
    setupDb()

    const result = await mirrorSubmission({ chain: 'bsc', agentId: 7, reference: REF })

    expect(result).toEqual({ ok: true, status: 'mirrored', txHash: TX })
    expect(writeContractMock).toHaveBeenCalledTimes(1)
    const call = writeContractMock.mock.calls[0][0]
    expect(call.address).toBe(ORACLE)
    expect(call.functionName).toBe('mirrorToRegistry')
    expect(call.args).toEqual([7n])
    expect(writes.at(-1)?.params).toEqual(['bsc', 7, '2500000000000000000', '3', TX])
    expect(updates.at(-1)?.params[2]).toBe('mirrored')
  })

  it('writer 未配置 → skipped，不写链不落库', async () => {
    ;(config as any).settlementWriterPrivateKey = ''
    const result = await mirrorSubmission({ chain: 'bsc', agentId: 7, reference: REF })
    expect(result).toEqual({ ok: false, status: 'skipped', reason: 'writer_not_configured' })
    expect(writeContractMock).not.toHaveBeenCalled()
    expect(updates).toHaveLength(0)
  })

  it('读不到 Oracle 信誉（未部署/RPC 失败）→ mirror_failed(oracle_unreadable)', async () => {
    readOracleMock.mockResolvedValue(null)
    setupDb()
    const result = await mirrorSubmission({ chain: 'bsc', agentId: 7, reference: REF })
    expect(result.status).toBe('mirror_failed')
    expect(result.reason).toBe('oracle_unreadable')
    expect(writeContractMock).not.toHaveBeenCalled()
  })

  it('weight=0 → mirror_failed(nothing_to_mirror) 并落库', async () => {
    readOracleMock.mockResolvedValue({ weight: 0n, settledCount: 0n })
    setupDb()
    const result = await mirrorSubmission({ chain: 'bsc', agentId: 7, reference: REF })
    expect(result).toMatchObject({ status: 'mirror_failed', reason: 'nothing_to_mirror' })
    expect(updates.at(-1)?.params[2]).toBe('mirror_failed')
  })

  it('聚合快照未变化 → 不重复发交易，仅标记 mirrored', async () => {
    readOracleMock.mockResolvedValue({ weight: 1000000000000000000n, settledCount: 2n })
    setupDb([], { 7: { weight: '1000000000000000000', settled_count: '2' } })
    const result = await mirrorSubmission({ chain: 'bsc', agentId: 7, reference: REF })
    expect(result).toMatchObject({ ok: true, status: 'mirrored', reason: 'unchanged' })
    expect(writeContractMock).not.toHaveBeenCalled()
    expect(updates.at(-1)?.params[2]).toBe('mirrored')
  })

  it('广播失败 → mirror_failed 并记录 error（可重试）', async () => {
    readOracleMock.mockResolvedValue({ weight: 1000000000000000000n, settledCount: 1n })
    setupDb()
    writeContractMock.mockRejectedValueOnce(new Error('nonce too low'))
    const result = await mirrorSubmission({ chain: 'bsc', agentId: 7, reference: REF })
    expect(result).toMatchObject({ status: 'mirror_failed', reason: 'nonce too low' })
    expect(updates.at(-1)?.params[2]).toBe('mirror_failed')
  })
})

describe('P4.3 补偿扫描', () => {
  it('扫描 submitted / mirror_failed 行并逐条重试', async () => {
    readOracleMock.mockResolvedValue({ weight: 1000000000000000000n, settledCount: 1n })
    setupDb([
      { chain: 'bsc', agent_id: 7, reference: 'ref-a' },
      { chain: 'bsc', agent_id: 8, reference: 'ref-b' },
    ])

    const result = await runReputationMirrorPass()

    expect(result.checked).toBe(2)
    expect(result.mirrored).toBe(2)
    expect(writeContractMock).toHaveBeenCalledTimes(2)
    expect(result.results.map((r) => r.reference)).toEqual(['ref-a', 'ref-b'])
  })
})
