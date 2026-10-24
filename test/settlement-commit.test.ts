// Actora Gateway — WS9 结算承诺中继（Option A）单测
// 覆盖：未开启 / 记录不存在 / 跨链 / 缺 agentId / 正常写入参数 / 合约幂等 / 广播失败。
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { keccak256, stringToHex } from 'viem'

const queryMock = vi.hoisted(() => vi.fn())
const writeContractMock = vi.hoisted(() => vi.fn())
const logMock = vi.hoisted(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }))

vi.mock('../src/lib/db', () => ({
  getPool: () => ({ query: queryMock }),
}))

vi.mock('../src/config', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/config')>()
  return {
    config: {
      ...actual.config,
      settlementCommitEnabled: true,
      settlementRegistryBsc: '0x9999999999999999999999999999999999999999',
      settlementRegistryBase: '0x8888888888888888888888888888888888888888',
      settlementWriterPrivateKey: `0x${'11'.repeat(32)}`,
    },
  }
})

vi.mock('viem/accounts', () => ({
  privateKeyToAccount: () => ({ address: '0x7777777777777777777777777777777777777777' }),
}))

vi.mock('viem', async (importOriginal) => {
  const actual = await importOriginal<typeof import('viem')>()
  return {
    ...actual,
    createWalletClient: () => ({ writeContract: writeContractMock }),
  }
})

vi.mock('../src/services/chain-data-reader', () => ({ log: logMock }))

import { commitSettlementByReference, settlementCommitEnabled } from '../src/services/settlement-commit'
import { config } from '../src/config'

const PAYER = '0x1111111111111111111111111111111111111111'
const ASSET = '0x0000000000000000000000000000000000000000'
const REF = '0xabc123'

function row(overrides: Record<string, unknown> = {}) {
  return {
    reference: REF,
    chain_id: 56,
    chain: 'bsc',
    payer: PAYER,
    amount_wei: '1000000',
    asset: ASSET,
    method: 'x402',
    metadata: { agentId: 7 },
    tx_hash: null,
    settled_at: '2026-10-21T00:00:00.000Z',
    ...overrides,
  }
}

function mockRow(r: ReturnType<typeof row> | null) {
  queryMock.mockImplementation(async (sql: unknown) => {
    if (typeof sql === 'string' && sql.includes('FROM payment_settlements WHERE reference = $1')) {
      return { rows: r ? [r] : [] }
    }
    return { rows: [] }
  })
}

describe('settlement-commit — WS9 Option A 中继', () => {
  beforeEach(() => {
    queryMock.mockReset()
    writeContractMock.mockReset()
    writeContractMock.mockResolvedValue('0xfeed')
    ;(config as any).settlementCommitEnabled = true
    ;(config as any).settlementCommitChain = 'bsc'
  })

  it('未开启 / 配置不全 → disabled，不读库不发交易', async () => {
    ;(config as any).settlementCommitEnabled = false
    expect(settlementCommitEnabled()).toBe(false)
    const r = await commitSettlementByReference(REF)
    expect(r).toEqual({ committed: false, reason: 'disabled' })
    expect(queryMock).not.toHaveBeenCalled()
    expect(writeContractMock).not.toHaveBeenCalled()
  })

  it('结算记录不存在 → not_found', async () => {
    mockRow(null)
    const r = await commitSettlementByReference(REF)
    expect(r).toEqual({ committed: false, reason: 'not_found' })
    expect(writeContractMock).not.toHaveBeenCalled()
  })

  it('该链未配置 SettlementRegistry → no_registry', async () => {
    mockRow(row({ chain: 'ethereum', chain_id: 1 }))
    const r = await commitSettlementByReference(REF)
    expect(r).toEqual({ committed: false, reason: 'no_registry' })
    expect(writeContractMock).not.toHaveBeenCalled()
  })

  it('按 record.chain 逐链路由：base 结算写 base registry', async () => {
    mockRow(row({ chain: 'base', chain_id: 8453 }))
    const r = await commitSettlementByReference(REF)
    expect(r).toEqual({ committed: true, txHash: '0xfeed' })
    const args = writeContractMock.mock.calls[0][0]
    expect(args.address).toBe('0x8888888888888888888888888888888888888888')
  })

  it('缺少 metadata.agentId → missing_agent（不猜测 agent）', async () => {
    mockRow(row({ metadata: {} }))
    const r = await commitSettlementByReference(REF)
    expect(r).toEqual({ committed: false, reason: 'missing_agent' })
    expect(writeContractMock).not.toHaveBeenCalled()
  })

  it('正常写入：settlementRef = keccak256(reference)，字段取自 getSettlement', async () => {
    mockRow(row())
    const r = await commitSettlementByReference(REF)

    expect(r).toEqual({ committed: true, txHash: '0xfeed' })
    expect(writeContractMock).toHaveBeenCalledTimes(1)
    const args = writeContractMock.mock.calls[0][0]
    expect(args.address).toBe('0x9999999999999999999999999999999999999999')
    expect(args.functionName).toBe('writeSettlement')
    expect(args.args).toEqual([
      keccak256(stringToHex(REF)),
      7n,
      PAYER,
      ASSET,
      1000000n,
      'x402',
      1792540800n, // 2026-10-21T00:00:00Z
    ])
  })

  it('metadata.rail 优先于结算 method', async () => {
    mockRow(row({ metadata: { agentId: '9', rail: 'a2a' } }))
    await commitSettlementByReference(REF)
    const args = writeContractMock.mock.calls[0][0]
    expect(args.args[1]).toBe(9n)
    expect(args.args[5]).toBe('a2a')
  })

  it('合约已写过（Registry__AlreadyWritten）→ 幂等成功', async () => {
    mockRow(row())
    writeContractMock.mockRejectedValueOnce(new Error('reverted: Registry__AlreadyWritten'))
    const r = await commitSettlementByReference(REF)
    expect(r).toEqual({ committed: true, reason: 'already_written' })
    expect(logMock.error).not.toHaveBeenCalled()
  })

  it('广播失败 → failed 并记录错误（不抛出）', async () => {
    mockRow(row())
    writeContractMock.mockRejectedValueOnce(new Error('insufficient funds for gas'))
    const r = await commitSettlementByReference(REF)
    expect(r).toEqual({ committed: false, reason: 'failed' })
    expect(logMock.error).toHaveBeenCalledTimes(1)
  })
})
