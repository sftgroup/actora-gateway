// ---------------------------------------------------------------------------
// Actora Gateway — 扫链匹配与调度单测（D5 骨架）
// 覆盖：足额 / 少付 / 错链 / 错币 / 超期 / 确认数不足，以及单轮调度的计数。
// ---------------------------------------------------------------------------
import { describe, it, expect, beforeEach, vi } from 'vitest'

const recordUnmatchedMock = vi.hoisted(() => vi.fn())
vi.mock('../src/services/deposit-addresses', () => ({
  recordUnmatchedDeposit: recordUnmatchedMock,
}))

import { matchDeposit, type ActiveDepositOrder } from '../src/services/deposit-matcher'
import { runDepositScanTick } from '../src/services/deposit-scan'
import type { KeelWalletTransaction } from '../src/services/keel-wallet'

const ADDRESS = '0xaaaabbbbccccddddeeeeffff0000111122223333'
const TOKEN = '0x8ac76a51cc950d9822d68b83fe1ad97b32cd580d'
const NOW = new Date('2026-11-13T10:00:00Z')

function order(overrides: Partial<ActiveDepositOrder> = {}): ActiveDepositOrder {
  return {
    intentId: 'plan-1',
    purpose: 'plan',
    chain: 'bsc',
    address: ADDRESS,
    assetAddress: TOKEN,
    assetSymbol: 'USDC',
    expectedUnits: 1_500_000n,
    expiresAt: new Date('2026-11-13T11:00:00Z'),
    ...overrides,
  }
}

function deposit(overrides: Partial<KeelWalletTransaction> = {}): KeelWalletTransaction {
  return {
    chain: 'bsc',
    txHash: `0x${'ab'.repeat(32)}`,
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

beforeEach(() => {
  vi.clearAllMocks()
})

describe('matchDeposit', () => {
  it('非本平台地址 → pending（不入账也不告警）', () => {
    const result = matchDeposit({
      deposit: deposit({ to: '0x1111111111111111111111111111111111111111' }),
      orders: [order()],
      confirmations: 15,
      now: NOW,
    })
    expect(result.kind).toBe('pending')
  })

  it('足额且确认数达标 → credit', () => {
    const result = matchDeposit({ deposit: deposit(), orders: [order()], confirmations: 15, now: NOW })
    expect(result.kind).toBe('credit')
  })

  it('多付按足额处理（不拦）', () => {
    const result = matchDeposit({
      deposit: deposit({ amount: '9999999' }),
      orders: [order()],
      confirmations: 15,
      now: NOW,
    })
    expect(result.kind).toBe('credit')
  })

  it('错链 → wrong_chain', () => {
    const result = matchDeposit({
      deposit: deposit({ chain: 'ethereum' }),
      orders: [order()],
      confirmations: 15,
      now: NOW,
    })
    expect(result.kind).toBe('wrong_chain')
  })

  it('同一地址挂着多链订单时，优先同链订单（不误判错链）', () => {
    const result = matchDeposit({
      deposit: deposit(),
      orders: [order({ intentId: 'plan-eth', chain: 'ethereum' }), order()],
      confirmations: 15,
      now: NOW,
    })
    expect(result.kind).toBe('credit')
    if (result.kind !== 'credit') return
    expect(result.order.intentId).toBe('plan-1')
  })

  it('只有他链同址订单 → 仍判 wrong_chain', () => {
    const result = matchDeposit({
      deposit: deposit(),
      orders: [order({ intentId: 'plan-eth', chain: 'ethereum' })],
      confirmations: 15,
      now: NOW,
    })
    expect(result.kind).toBe('wrong_chain')
  })

  it('错币 → wrong_asset', () => {
    const result = matchDeposit({
      deposit: deposit({ token: '0x55d398326f99059ff775485246999027b3197955' }),
      orders: [order()],
      confirmations: 15,
      now: NOW,
    })
    expect(result.kind).toBe('wrong_asset')
  })

  it('确认数不足 → pending，不落库', () => {
    const result = matchDeposit({
      deposit: deposit({ confirmations: 3 }),
      orders: [order()],
      confirmations: 15,
      now: NOW,
    })
    expect(result.kind).toBe('pending')
  })

  it('少付：有效期内等补足，过期后落 underpaid', () => {
    const short = deposit({ amount: '1000000' })
    expect(matchDeposit({ deposit: short, orders: [order()], confirmations: 15, now: NOW }).kind).toBe('pending')

    const expiredOrder = order({ expiresAt: new Date('2026-11-13T09:00:00Z') })
    expect(
      matchDeposit({ deposit: short, orders: [expiredOrder], confirmations: 15, now: NOW }).kind,
    ).toBe('underpaid')
  })

  it('足额但地址已过期 → late（不复活订单）', () => {
    const result = matchDeposit({
      deposit: deposit(),
      orders: [order({ expiresAt: new Date('2026-11-13T09:00:00Z') })],
      confirmations: 15,
      now: NOW,
    })
    expect(result.kind).toBe('late')
  })

  it('金额不可解析 → pending', () => {
    const result = matchDeposit({
      deposit: deposit({ amount: 'not-a-number' }),
      orders: [order()],
      confirmations: 15,
      now: NOW,
    })
    expect(result.kind).toBe('pending')
  })
})

describe('runDepositScanTick', () => {
  it('该链无活跃订单时不拉流水', async () => {
    const listDeposits = vi.fn()
    const credit = vi.fn()

    const result = await runDepositScanTick(
      {
        chains: ['bsc'],
        confirmations: { bsc: 15, ethereum: 12, base: 12 },
        listActiveOrders: vi.fn().mockResolvedValue([]),
        listDeposits,
        credit,
      },
      NOW,
    )

    expect(listDeposits).not.toHaveBeenCalled()
    expect(result).toEqual({ chains: 0, waiting: 0, credited: 0, unmatched: 0, pending: 0, failed: 0 })
  })

  it('足额入账调 credit，异常流水落 unmatched', async () => {
    const credit = vi.fn().mockResolvedValue(undefined)
    const orders = [order()]

    const result = await runDepositScanTick(
      {
        chains: ['bsc'],
        confirmations: { bsc: 15, ethereum: 12, base: 12 },
        listActiveOrders: vi.fn().mockResolvedValue(orders),
        listDeposits: vi
          .fn()
          .mockResolvedValue([
            deposit(),
            deposit({ txHash: `0x${'cd'.repeat(32)}`, token: '0x55d398326f99059ff775485246999027b3197955' }),
          ]),
        credit,
      },
      NOW,
    )

    expect(credit).toHaveBeenCalledTimes(1)
    expect(credit).toHaveBeenCalledWith(orders[0], expect.objectContaining({ token: TOKEN }))
    expect(recordUnmatchedMock).toHaveBeenCalledWith({
      chain: 'bsc',
      txHash: `0x${'cd'.repeat(32)}`,
      logIndex: 0,
      fromAddress: '0x2222222222222222222222222222222222222222',
      toAddress: ADDRESS,
      assetSymbol: 'USDC',
      units: '1500000',
      intentId: 'plan-1',
      reason: 'wrong_asset',
      note: 'scan:wrong_asset',
    })
    expect(result).toEqual({ chains: 1, waiting: 1, credited: 1, unmatched: 1, pending: 0, failed: 0 })
  })

  it('单笔核销失败只计数，不中断整轮', async () => {
    const credit = vi.fn().mockRejectedValue(new Error('rpc timeout'))

    const result = await runDepositScanTick(
      {
        chains: ['bsc'],
        confirmations: { bsc: 15, ethereum: 12, base: 12 },
        listActiveOrders: vi.fn().mockResolvedValue([order()]),
        listDeposits: vi.fn().mockResolvedValue([deposit()]),
        credit,
      },
      NOW,
    )

    expect(result).toEqual({ chains: 1, waiting: 1, credited: 0, unmatched: 0, pending: 0, failed: 1 })
  })

  it('只剩宽限期订单 → waiting=0（下一轮降频）', async () => {
    const result = await runDepositScanTick(
      {
        chains: ['bsc'],
        confirmations: { bsc: 15, ethereum: 12, base: 12 },
        listActiveOrders: vi.fn().mockResolvedValue([
          order({ expiresAt: new Date('2026-11-13T09:00:00Z') }),
        ]),
        listDeposits: vi.fn().mockResolvedValue([]),
        credit: vi.fn(),
      },
      NOW,
    )

    expect(result.waiting).toBe(0)
    expect(result.chains).toBe(1)
  })
})
