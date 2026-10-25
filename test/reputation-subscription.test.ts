// Actora Gateway — 订阅结算写 V2 Oracle 单测
// 覆盖：V2 未配置 / 无订阅 / 已记录 / 已取消 / 正常写入 / 合约幂等 / 广播失败。
import { describe, it, expect, vi, beforeEach } from 'vitest'

const queryMock = vi.hoisted(() => vi.fn())
const readContractMock = vi.hoisted(() => vi.fn())
const writeContractMock = vi.hoisted(() => vi.fn())
const mirrorMock = vi.hoisted(() => vi.fn())
const logMock = vi.hoisted(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }))

vi.mock('../src/lib/db', () => ({
  getPool: () => ({ query: queryMock }),
}))

vi.mock('../src/services/chain-data-reader', () => ({ log: logMock }))

vi.mock('../src/services/reputation-mirror', () => ({ mirrorSubmission: mirrorMock }))

vi.mock('../src/services/chain-config', () => ({
  CHAINS: {
    bsc: {
      chainId: 56,
      rpcUrl: 'https://bsc.example',
      subscriptionManager: '0x2222222222222222222222222222222222222222',
      paymentReputationOracleV2: '0x3333333333333333333333333333333333333333',
    },
  },
  rpcTransport: () => ({}),
}))

vi.mock('../src/config', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/config')>()
  return {
    config: {
      ...actual.config,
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
    createPublicClient: () => ({ readContract: readContractMock }),
    createWalletClient: () => ({ writeContract: writeContractMock }),
  }
})

import { recordSubscriptionSettlement } from '../src/services/reputation-subscription'

const SUBSCRIBER = '0x1111111111111111111111111111111111111111'
const AGENT_ID = 7
const SUB_ID = 42n

/** ERC8004SubscriptionManager.Subscription 的 16 字段结构（测试只关心其中几项）。 */
function sub(overrides: Record<string, unknown> = {}) {
  return {
    subscriptionId: SUB_ID,
    planId: 1n,
    agentId: BigInt(AGENT_ID),
    subscriber: SUBSCRIBER,
    status: 0, // 0=Active
    planType: 0,
    startDate: 1n,
    nextBillingDate: 2n,
    endDate: 0n,
    currentPeriodUsage: 0n,
    totalUsage: 0n,
    remainingUsage: 0n,
    totalPaid: 1000n,
    createdAt: 1n,
    lastPaymentDate: 1n,
    paymentToken: '0x0000000000000000000000000000000000000000',
    ...overrides,
  }
}

function mockReads(opts: { subs?: ReturnType<typeof sub>[]; last?: bigint } = {}) {
  readContractMock.mockImplementation(async (call: any) => {
    if (call.functionName === 'getUserSubscriptions') return opts.subs ?? [sub()]
    if (call.functionName === 'lastSubscriptionIdOf') return opts.last ?? 0n
    throw new Error(`unexpected function ${call.functionName}`)
  })
}

function mockDb(existingStatus: string | null = null) {
  queryMock.mockImplementation(async (sql: unknown) => {
    if (typeof sql === 'string' && sql.includes('SELECT status FROM reputation_submissions')) {
      return { rows: existingStatus ? [{ status: existingStatus }] : [] }
    }
    return { rows: [] }
  })
}

describe('reputation-subscription — 订阅结算写 V2', () => {
  beforeEach(() => {
    queryMock.mockReset()
    readContractMock.mockReset()
    writeContractMock.mockReset()
    mirrorMock.mockReset()
    mirrorMock.mockResolvedValue({ ok: true, status: 'mirrored' })
    writeContractMock.mockResolvedValue('0xfeed')
    logMock.info.mockReset()
    logMock.warn.mockReset()
    logMock.error.mockReset()
  })

  it('V2 Oracle 未配置 → not_configured，不读链不发交易', async () => {
    const { CHAINS } = await import('../src/services/chain-config')
    const saved = CHAINS.bsc.paymentReputationOracleV2
    ;(CHAINS.bsc as any).paymentReputationOracleV2 = ''
    const r = await recordSubscriptionSettlement({ chain: 'bsc', agentId: AGENT_ID, subscriber: SUBSCRIBER })
    expect(r.status).toBe('not_configured')
    expect(readContractMock).not.toHaveBeenCalled()
    expect(writeContractMock).not.toHaveBeenCalled()
    ;(CHAINS.bsc as any).paymentReputationOracleV2 = saved
  })

  it('无该 agent 的订阅 → no_subscription', async () => {
    mockReads({ subs: [sub({ agentId: 9n })] })
    mockDb()
    const r = await recordSubscriptionSettlement({ chain: 'bsc', agentId: AGENT_ID, subscriber: SUBSCRIBER })
    expect(r.status).toBe('no_subscription')
    expect(writeContractMock).not.toHaveBeenCalled()
  })

  it('最新一期有更高 id 时取最大 id（跳过旧订阅）', async () => {
    mockReads({ subs: [sub({ subscriptionId: 11n }), sub({ subscriptionId: 42n })] })
    mockDb()
    writeContractMock.mockResolvedValue('0xfeed')
    const r = await recordSubscriptionSettlement({ chain: 'bsc', agentId: AGENT_ID, subscriber: SUBSCRIBER })
    expect(r.subscriptionId).toBe(42)
    expect(writeContractMock.mock.calls[0][0].args).toEqual([BigInt(AGENT_ID), SUBSCRIBER, SUB_ID])
  })

  it('Oracle 已记录同一订阅 → already_recorded，不发交易', async () => {
    mockReads({ last: SUB_ID })
    mockDb()
    const r = await recordSubscriptionSettlement({ chain: 'bsc', agentId: AGENT_ID, subscriber: SUBSCRIBER })
    expect(r).toEqual({ ok: true, status: 'already_recorded', subscriptionId: 42 })
    expect(writeContractMock).not.toHaveBeenCalled()
  })

  it('最新订阅已取消（status=1）→ cancelled，不写链', async () => {
    mockReads({ subs: [sub({ status: 1 })] })
    mockDb()
    const r = await recordSubscriptionSettlement({ chain: 'bsc', agentId: AGENT_ID, subscriber: SUBSCRIBER })
    expect(r.status).toBe('cancelled')
    expect(writeContractMock).not.toHaveBeenCalled()
  })

  it('正常写入：参数正确 + 落库 submitted + 触发镜像', async () => {
    mockReads()
    mockDb()
    const r = await recordSubscriptionSettlement({ chain: 'bsc', agentId: AGENT_ID, subscriber: SUBSCRIBER })

    expect(r).toEqual({ ok: true, status: 'recorded', subscriptionId: 42, txHash: '0xfeed' })
    const args = writeContractMock.mock.calls[0][0]
    expect(args.address).toBe('0x3333333333333333333333333333333333333333')
    expect(args.functionName).toBe('submitSubscriptionSettlement')
    expect(args.args).toEqual([BigInt(AGENT_ID), SUBSCRIBER, SUB_ID])

    const insert = queryMock.mock.calls.find((c) => String(c[0]).includes('INSERT INTO reputation_submissions'))
    expect(insert?.[1][0]).toBe('subscription:42')
    expect(insert?.[1][4]).toBe('1000')

    const update = queryMock.mock.calls.find((c) => String(c[0]).includes('SET status = $3'))
    expect(update?.[1]).toEqual(['bsc', 'subscription:42', 'submitted', null, '0xfeed'])

    await new Promise((r) => setTimeout(r, 0))
    expect(mirrorMock).toHaveBeenCalledWith({ chain: 'bsc', agentId: AGENT_ID, reference: 'subscription:42' })
  })

  it('合约已记录（SettlementAlreadyUsed）→ already_recorded', async () => {
    mockReads()
    mockDb()
    writeContractMock.mockRejectedValueOnce(new Error('reverted: Oracle__SettlementAlreadyUsed()'))
    const r = await recordSubscriptionSettlement({ chain: 'bsc', agentId: AGENT_ID, subscriber: SUBSCRIBER })
    expect(r.status).toBe('already_recorded')
  })

  it('广播失败 → failed 并落库错误（不抛出）', async () => {
    mockReads()
    mockDb()
    writeContractMock.mockRejectedValueOnce(new Error('insufficient funds for gas'))
    const r = await recordSubscriptionSettlement({ chain: 'bsc', agentId: AGENT_ID, subscriber: SUBSCRIBER })
    expect(r.status).toBe('failed')
    const update = queryMock.mock.calls.find((c) => String(c[0]).includes('SET status = $3'))
    expect(update?.[1][2]).toBe('failed')
  })
})
