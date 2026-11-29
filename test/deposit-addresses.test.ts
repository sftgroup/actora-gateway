// ---------------------------------------------------------------------------
// Actora Gateway — 订单专属收款地址服务单测（D2）
// 覆盖：开关/灰度链、首次建址、幂等命中、并发落库、Provider 异常、
//       地址复用拒绝、未匹配入账写入。不碰真实 DB / 网络。
// ---------------------------------------------------------------------------
import { describe, it, expect, beforeEach, vi } from 'vitest'

const cfg = vi.hoisted(() => ({
  depositAddressesEnabled: true,
  depositAddressChains: ['bsc'],
}))
const queryMock = vi.hoisted(() => vi.fn())

vi.mock('../src/config', () => ({ config: cfg }))
vi.mock('../src/lib/db', () => ({ getPool: () => ({ query: queryMock }) }))

import {
  DepositAddressError,
  ensureDepositAddress,
  getDepositAddress,
  isDepositAddressEnabled,
  recordUnmatchedDeposit,
  setDepositAddressProvider,
} from '../src/services/deposit-addresses'

const ROW = {
  intent_id: 'plan-1',
  tenant_id: 'tenant-1',
  chain: 'bsc',
  provider: 'keel_waas',
  wallet_id: 'w_1',
  address: '0xaaaabbbbccccddddeeeeffff0000111122223333',
  asset_symbol: 'USDC',
  created_at: new Date('2026-11-13T00:00:00Z'),
  swept_units: '0',
  swept_at: null,
  sweep_tx: null,
}

function routeQueries(handlers: {
  select?: () => unknown[]
  insert?: () => unknown[]
  unmatched?: () => unknown[]
}) {
  queryMock.mockImplementation(async (sql: string) => {
    if (sql.includes('INSERT INTO unmatched_deposits')) {
      return { rows: handlers.unmatched?.() ?? [] }
    }
    if (sql.includes('INSERT INTO deposit_addresses')) {
      return { rows: handlers.insert?.() ?? [] }
    }
    if (sql.includes('FROM deposit_addresses')) {
      return { rows: handlers.select?.() ?? [] }
    }
    throw new Error(`unexpected SQL: ${sql}`)
  })
}

const PARAMS = { intentId: 'plan-1', tenantId: 'tenant-1', chain: 'bsc' as const, symbol: 'USDC' }

beforeEach(() => {
  queryMock.mockReset()
  setDepositAddressProvider(null)
  cfg.depositAddressesEnabled = true
  cfg.depositAddressChains = ['bsc']
})

describe('isDepositAddressEnabled', () => {
  it('开关关闭或链不在灰度列表时为 false', () => {
    expect(isDepositAddressEnabled('bsc')).toBe(true)
    expect(isDepositAddressEnabled('ethereum')).toBe(false)
    cfg.depositAddressesEnabled = false
    expect(isDepositAddressEnabled('bsc')).toBe(false)
    expect(isDepositAddressEnabled()).toBe(false)
  })
})

describe('ensureDepositAddress', () => {
  it('首次调用建址并落库', async () => {
    const createWallet = vi.fn().mockResolvedValue({
      walletId: 'w_1',
      address: '0xAAAABBBBCCCCDDDDEEEEFFFF0000111122223333',
    })
    setDepositAddressProvider({ createWallet })
    routeQueries({ select: () => [], insert: () => [ROW] })

    const result = await ensureDepositAddress(PARAMS)

    expect(createWallet).toHaveBeenCalledWith({ chain: 'bsc', reference: 'intent:plan-1' })
    expect(result).toEqual({ address: ROW.address, walletId: 'w_1', created: true })
    const [insertSql, insertParams] = queryMock.mock.calls.at(-1)!
    expect(insertSql).toContain('INSERT INTO deposit_addresses')
    expect(insertParams).toEqual([ROW.intent_id, 'tenant-1', 'bsc', 'w_1', ROW.address, 'USDC'])
  })

  it('同一订单重复调用直接返回已有地址，不再调用 Provider', async () => {
    const createWallet = vi.fn()
    setDepositAddressProvider({ createWallet })
    routeQueries({ select: () => [ROW] })

    const result = await ensureDepositAddress(PARAMS)

    expect(createWallet).not.toHaveBeenCalled()
    expect(result).toEqual({ address: ROW.address, walletId: 'w_1', created: false })
  })

  it('并发建址落库失败时以先落库的地址为准', async () => {
    setDepositAddressProvider({
      createWallet: vi.fn().mockResolvedValue({ walletId: 'w_2', address: '0x1111111111111111111111111111111111111111' }),
    })
    let selects = 0
    routeQueries({
      select: () => (++selects === 1 ? [] : [ROW]),
      insert: () => [],
    })

    const result = await ensureDepositAddress(PARAMS)

    expect(result).toEqual({ address: ROW.address, walletId: 'w_1', created: false })
  })

  it('Provider 异常 → 503 且订单可重试', async () => {
    setDepositAddressProvider({
      createWallet: vi.fn().mockRejectedValue(new Error('keel timeout')),
    })
    routeQueries({ select: () => [] })

    const err = await ensureDepositAddress(PARAMS).catch((e) => e)

    expect(err).toBeInstanceOf(DepositAddressError)
    expect(err.status).toBe(503)
    expect(err.message).toContain('keel timeout')
  })

  it('Provider 返回非法地址 → 503，且不落库', async () => {
    setDepositAddressProvider({
      createWallet: vi.fn().mockResolvedValue({ walletId: 'w_1', address: '0x1234' }),
    })
    routeQueries({ select: () => [] })

    const err = await ensureDepositAddress(PARAMS).catch((e) => e)

    expect(err).toBeInstanceOf(DepositAddressError)
    expect(err.status).toBe(503)
    expect(queryMock.mock.calls.some(([sql]) => String(sql).includes('INSERT INTO deposit_addresses'))).toBe(false)
  })

  it('远端复用地址（唯一键冲突）→ 503 失败关闭', async () => {
    setDepositAddressProvider({
      createWallet: vi.fn().mockResolvedValue({ walletId: 'w_1', address: '0x1111111111111111111111111111111111111111' }),
    })
    queryMock.mockImplementation(async (sql: string) => {
      if (sql.includes('INSERT INTO deposit_addresses')) {
        throw Object.assign(new Error('duplicate key'), { code: '23505' })
      }
      return { rows: [] }
    })

    const err = await ensureDepositAddress(PARAMS).catch((e) => e)

    expect(err).toBeInstanceOf(DepositAddressError)
    expect(err.status).toBe(503)
    expect(err.message).toContain('reused')
  })

  it('开关关闭时直接 503，不建址', async () => {
    cfg.depositAddressesEnabled = false
    const createWallet = vi.fn()
    setDepositAddressProvider({ createWallet })

    const err = await ensureDepositAddress(PARAMS).catch((e) => e)

    expect(err).toBeInstanceOf(DepositAddressError)
    expect(err.status).toBe(503)
    expect(createWallet).not.toHaveBeenCalled()
    expect(queryMock).not.toHaveBeenCalled()
  })

  it('未注入 Provider 时 503', async () => {
    routeQueries({ select: () => [] })

    const err = await ensureDepositAddress(PARAMS).catch((e) => e)

    expect(err).toBeInstanceOf(DepositAddressError)
    expect(err.status).toBe(503)
    expect(err.message).toContain('provider is not configured')
  })
})

describe('recordUnmatchedDeposit', () => {
  it('写入时统一小写并透传原因', async () => {
    routeQueries({ unmatched: () => [{ id: 1 }] })

    await recordUnmatchedDeposit({
      chain: 'bsc',
      txHash: '0xABC0000000000000000000000000000000000000000000000000000000000000',
      fromAddress: '0xDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDD',
      toAddress: '0xAAAABBBBCCCCDDDDEEEEFFFF0000111122223333',
      assetSymbol: 'USDC',
      units: '1000000',
      intentId: 'plan-1',
      reason: 'wrong_chain',
    })

    const [, params] = queryMock.mock.calls.at(-1)!
    expect(params).toEqual([
      'bsc',
      '0xabc0000000000000000000000000000000000000000000000000000000000000',
      0,
      '0xdddddddddddddddddddddddddddddddddddddddd',
      ROW.address,
      'USDC',
      '1000000',
      'plan-1',
      'wrong_chain',
      null,
    ])
  })
})

describe('getDepositAddress', () => {
  it('未命中返回 null', async () => {
    routeQueries({ select: () => [] })
    await expect(getDepositAddress('plan-x')).resolves.toBeNull()
  })
})
