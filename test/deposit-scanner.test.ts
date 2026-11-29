// ---------------------------------------------------------------------------
// Actora Gateway — 订单专属地址扫链 worker 单测（D5 实装）
// 覆盖：开关/灰度链过滤、无凭证跳过、订单查询映射、套餐/买包核销分流、
//       过期竞态落 unmatched、单笔失败不中断。
// ---------------------------------------------------------------------------
import { describe, it, expect, vi, beforeEach } from 'vitest'

const cfg = vi.hoisted(() => ({
  depositAddressesEnabled: true,
  depositAddressChains: ['bsc'],
  depositScanGraceHours: 24,
  depositScanIntervalMs: 20_000,
  depositScanSlowIntervalMs: 300_000,
  depositConfirmationsBsc: 15,
  depositConfirmationsEthereum: 12,
  depositConfirmationsBase: 15,
}))

const queryMock = vi.hoisted(() => vi.fn())
const isPrimaryInstanceMock = vi.hoisted(() => vi.fn(() => true))
const recordUnmatchedMock = vi.hoisted(() => vi.fn())
const getKeelWalletClientMock = vi.hoisted(() => vi.fn())
const confirmPlanOrderMock = vi.hoisted(() => vi.fn())
const confirmPackOrderMock = vi.hoisted(() => vi.fn())

const PlatformOrderError = vi.hoisted(() => {
  class PlatformOrderError extends Error {
    status: number
    constructor(status: number, message: string) {
      super(message)
      this.name = 'PlatformOrderError'
      this.status = status
    }
  }
  return PlatformOrderError
})

vi.mock('../src/config', () => ({ config: cfg }))
vi.mock('../src/lib/db', () => ({ getPool: () => ({ query: queryMock }) }))
vi.mock('../src/lib/instance', () => ({ isPrimaryInstance: isPrimaryInstanceMock }))
vi.mock('../src/services/deposit-addresses', () => ({
  isDepositAddressEnabled: (chain?: string) =>
    cfg.depositAddressesEnabled &&
    (chain === undefined || cfg.depositAddressChains.includes(chain.toLowerCase())),
  recordUnmatchedDeposit: recordUnmatchedMock,
}))
vi.mock('../src/services/keel-deposit-provider', () => ({
  getKeelWalletClient: getKeelWalletClientMock,
}))
vi.mock('../src/services/plan-orders', () => ({ confirmPlanOrder: confirmPlanOrderMock }))
vi.mock('../src/services/pack-orders', () => ({ confirmPackOrder: confirmPackOrderMock }))
vi.mock('../src/services/platform-orders', () => ({ PlatformOrderError }))
vi.mock('../src/services/chain-data-reader', () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}))

import {
  depositConfirmations,
  depositScanChains,
  runDepositScanOnce,
} from '../src/services/deposit-scanner'

const ADDRESS = '0xaaaabbbbccccddddeeeeffff0000111122223333'
const TOKEN = '0x8ac76a51cc950d9822d68b83fe1ad97b32cd580d'
const TX = `0x${'ab'.repeat(32)}`
const NOW = new Date('2026-11-13T10:00:00Z')

function orderRow(overrides: Record<string, unknown> = {}) {
  return {
    intent_id: 'plan-1',
    address: ADDRESS,
    asset_symbol: 'USDC',
    purpose: 'plan',
    chain: 'bsc',
    expected_units: '1500000',
    expires_at: new Date('2026-11-13T11:00:00Z'),
    asset_address: TOKEN,
    ...overrides,
  }
}

function deposit(overrides: Record<string, unknown> = {}) {
  return {
    chain: 'bsc',
    txHash: TX,
    logIndex: 0,
    from: '0x2222222222222222222222222222222222222222',
    to: ADDRESS,
    token: TOKEN,
    amount: '1500000',
    confirmations: 20,
    blockNumber: 1,
    ...overrides,
  }
}

function wallet(overrides: Record<string, unknown> = {}) {
  return {
    createWallet: vi.fn(),
    address: vi.fn(),
    transactions: vi.fn().mockResolvedValue([deposit()]),
    send: vi.fn(),
    ...overrides,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  queryMock.mockReset()
  cfg.depositAddressesEnabled = true
  cfg.depositAddressChains = ['bsc']
  isPrimaryInstanceMock.mockReturnValue(true)
  queryMock.mockResolvedValue({ rows: [orderRow()] })
  getKeelWalletClientMock.mockReturnValue(wallet())
  confirmPlanOrderMock.mockResolvedValue({ status: 'paid' })
  confirmPackOrderMock.mockResolvedValue({ status: 'paid' })
})

describe('depositScanChains', () => {
  it('总开关关闭 → 不扫任何链', () => {
    cfg.depositAddressesEnabled = false
    expect(depositScanChains()).toEqual([])
  })

  it('只保留灰度链与结算链白名单的交集', () => {
    cfg.depositAddressChains = ['bsc', 'solana', 'ethereum']
    expect(depositScanChains()).toEqual(['bsc', 'ethereum'])
  })

  it('确认数按配置分链', () => {
    expect(depositConfirmations()).toEqual({ bsc: 15, ethereum: 12, base: 15 })
  })
})

describe('runDepositScanOnce', () => {
  it('开关关闭 / 无 Keel 凭证 → 返回 null，不查库', async () => {
    cfg.depositAddressesEnabled = false
    await expect(runDepositScanOnce(NOW)).resolves.toBeNull()

    cfg.depositAddressesEnabled = true
    getKeelWalletClientMock.mockReturnValue(null)
    await expect(runDepositScanOnce(NOW)).resolves.toBeNull()
    expect(queryMock).not.toHaveBeenCalled()
  })

  it('订单查询带灰度链 / 宽限窗口 / 上限，并按 bigint 映射', async () => {
    await runDepositScanOnce(NOW)

    const [sql, params] = queryMock.mock.calls[0]
    expect(String(sql)).toContain('FROM deposit_addresses d')
    expect(String(sql)).toContain("p.status = 'created'")
    expect(String(sql)).toContain('make_interval(hours => $2)')
    // 跨链订单也要参与匹配（错链判定），同链优先排序。
    expect(String(sql)).toContain('ORDER BY (d.chain = $1) DESC')
    expect(String(sql)).not.toContain('WHERE d.chain = $1')
    expect(params).toEqual(['bsc', 24, 500])
  })

  it('足额套餐入账 → confirmPlanOrder 并计入 credited', async () => {
    const result = await runDepositScanOnce(NOW)

    expect(confirmPlanOrderMock).toHaveBeenCalledWith({ intentId: 'plan-1', txHash: TX, chain: 'bsc' })
    expect(confirmPackOrderMock).not.toHaveBeenCalled()
    expect(result).toMatchObject({ credited: 1, failed: 0, waiting: 1 })
  })

  it('足额买包入账 → confirmPackOrder', async () => {
    queryMock.mockResolvedValue({ rows: [orderRow({ intent_id: 'pack-1', purpose: 'pack' })] })

    await runDepositScanOnce(NOW)

    expect(confirmPackOrderMock).toHaveBeenCalledWith({ intentId: 'pack-1', txHash: TX, chain: 'bsc' })
    expect(confirmPlanOrderMock).not.toHaveBeenCalled()
  })

  it('核销被拒（订单已过期）→ 落 unmatched late，计入 unmatched 而非 failed', async () => {
    confirmPlanOrderMock.mockRejectedValue(new PlatformOrderError(409, 'plan order has expired; please create a new one'))

    const result = await runDepositScanOnce(NOW)

    expect(recordUnmatchedMock).toHaveBeenCalledWith(
      expect.objectContaining({ reason: 'late', note: 'scan:credit-rejected', intentId: 'plan-1' }),
    )
    expect(result).toMatchObject({ credited: 0, unmatched: 1, failed: 0 })
  })

  it('该 tx 已被其他订单用掉 → 落 unmatched duplicate', async () => {
    confirmPlanOrderMock.mockRejectedValue(
      new PlatformOrderError(409, 'plan order is already settled by another transaction'),
    )

    const result = await runDepositScanOnce(NOW)

    expect(recordUnmatchedMock).toHaveBeenCalledWith(
      expect.objectContaining({ reason: 'duplicate', note: 'scan:duplicate' }),
    )
    expect(result).toMatchObject({ credited: 0, unmatched: 1, failed: 0 })
  })

  it('paid_tx 唯一冲突（23505）→ 落 unmatched duplicate', async () => {
    confirmPlanOrderMock.mockRejectedValue(Object.assign(new Error('duplicate key'), { code: '23505' }))

    const result = await runDepositScanOnce(NOW)

    expect(recordUnmatchedMock).toHaveBeenCalledWith(expect.objectContaining({ reason: 'duplicate' }))
    expect(result).toMatchObject({ credited: 0, unmatched: 1, failed: 0 })
  })

  it('非 409 / 非唯一冲突的核销异常不落 unmatched，只计 failed', async () => {
    confirmPlanOrderMock.mockRejectedValue(new Error('rpc timeout'))

    const result = await runDepositScanOnce(NOW)

    expect(recordUnmatchedMock).not.toHaveBeenCalled()
    expect(result).toMatchObject({ credited: 0, unmatched: 0, failed: 1 })
  })

  it('该链无活跃订单时不拉流水（Keel 调用次数为 0）', async () => {
    queryMock.mockResolvedValue({ rows: [] })
    const transactions = vi.fn()
    getKeelWalletClientMock.mockReturnValue(wallet({ transactions }))

    const result = await runDepositScanOnce(NOW)

    expect(transactions).not.toHaveBeenCalled()
    expect(result).toMatchObject({ chains: 0, credited: 0 })
  })
})
