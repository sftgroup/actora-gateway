// Actora Gateway — Token Packs unit tests (ACTORA_CHARGING_PLAN §7.1)
// Covers: spec/pricing, buyTokenPack (payment verify / payer match / idempotent),
// getActiveTokenPackBalance (sum + lazy expiry), consumeTokenPacks (single pack /
// cross-pack earliest-expiry / insufficient balance / no packs).
import { describe, it, expect, vi, beforeEach } from 'vitest'

const queryMock = vi.hoisted(() => vi.fn())

vi.mock('../src/lib/db', () => ({
  getPool: () => ({ query: queryMock }),
}))

vi.mock('../src/config', () => ({
  config: { fiatTokenUsdPrice: 1 },
}))

vi.mock('../src/services/chain-data-reader', () => ({
  log: { info: vi.fn(), error: vi.fn() },
}))

import {
  TOKEN_PACK_SPECS,
  getTokenPackSpec,
  resolveTokenPackAmountWei,
  buyTokenPack,
  getActiveTokenPackBalance,
  consumeTokenPacks,
  listTokenPacks,
} from '../src/services/token-packs'

const SUB = '0xabcdefabcdefabcdefabcdefabcdefabcdefabcd'

function mockQueryByPrefix(handlers: Record<string, (sql: string, params: unknown[]) => { rows: unknown[] }>) {
  queryMock.mockImplementation(async (sql: string, params: unknown[]) => {
    for (const [prefix, fn] of Object.entries(handlers)) {
      if (sql.startsWith(prefix)) return fn(sql, params)
    }
    throw new Error(`Unmocked SQL: ${sql.slice(0, 80)}`)
  })
}

describe('token pack specs', () => {
  it('exposes the catalog from the charging plan', () => {
    expect(TOKEN_PACK_SPECS).toEqual([
      { id: '5m', label: '5M', tokens: 5_000_000, priceUsd: 9.9 },
      { id: '20m', label: '20M', tokens: 20_000_000, priceUsd: 29.9 },
      { id: '100m', label: '100M', tokens: 100_000_000, priceUsd: 99.9 },
    ])
  })

  it('resolves known packs and rejects unknown ones', async () => {
    expect(getTokenPackSpec('5m')?.tokens).toBe(5_000_000)
    expect(getTokenPackSpec('nope')).toBeNull()
    // USD → OXA wei with fiatTokenUsdPrice=1
    expect(await resolveTokenPackAmountWei('5m')).toBe(9_900_000_000_000_000_000n)
    expect(await resolveTokenPackAmountWei('nope')).toBeNull()
  })
})

describe('buyTokenPack', () => {
  beforeEach(() => {
    queryMock.mockReset()
  })

  it('activates a 30-day pack when payment is verified and payer matches', async () => {
    mockQueryByPrefix({
      'SELECT from_address': () => ({ rows: [{ from_address: SUB }] }),
      'INSERT INTO token_packs': () => ({
        rows: [{ id: 'pack-1', tokens: 5_000_000, expires_at: new Date('2026-09-28T00:00:00Z') }],
      }),
    })
    const pack = await buyTokenPack({
      subscriber: SUB,
      packId: '5m',
      txHash: '0xabc',
      chain: 'oxachain' as never,
      verify: async () => 9_900_000_000_000_000_000n,
    })
    expect(pack).toEqual({ packId: '5m', tokens: 5_000_000, expiresAt: '2026-09-28T00:00:00.000Z' })
    // INSERT 使用 wallet_address 定位租户 + reference 幂等
    const insert = queryMock.mock.calls.find((c: unknown[]) => (c[0] as string).startsWith('INSERT'))
    expect(insert![1]).toEqual([SUB.toLowerCase(), 5_000_000, 30, '0xabc'])
  })

  it('rejects when credited amount is below the pack price', async () => {
    queryMock.mockReset()
    const pack = await buyTokenPack({
      subscriber: SUB,
      packId: '5m',
      txHash: '0xabc',
      chain: 'oxachain' as never,
      verify: async () => 1n,
    })
    expect(pack).toBeNull()
  })

  it('rejects when the on-chain payer is not the subscriber', async () => {
    mockQueryByPrefix({
      'SELECT from_address': () => ({ rows: [{ from_address: '0x9999999999999999999999999999999999999999' }] }),
    })
    const pack = await buyTokenPack({
      subscriber: SUB,
      packId: '5m',
      txHash: '0xabc',
      chain: 'oxachain' as never,
      verify: async () => 9_900_000_000_000_000_000n,
    })
    expect(pack).toBeNull()
  })

  it('is idempotent: duplicate reference does not double-activate', async () => {
    mockQueryByPrefix({
      'SELECT from_address': () => ({ rows: [{ from_address: SUB }] }),
      'INSERT INTO token_packs': () => ({ rows: [] }), // ON CONFLICT DO NOTHING
    })
    const pack = await buyTokenPack({
      subscriber: SUB,
      packId: '5m',
      txHash: '0xabc',
      chain: 'oxachain' as never,
      verify: async () => 9_900_000_000_000_000_000n,
    })
    expect(pack).toBeNull()
  })
})

describe('getActiveTokenPackBalance', () => {
  beforeEach(() => {
    queryMock.mockReset()
  })

  it('lazily expires stale packs then sums remaining active balance', async () => {
    const calls: string[] = []
    mockQueryByPrefix({
      "UPDATE token_packs SET status = 'expired'": () => { calls.push('expire'); return { rows: [] } },
      'SELECT COALESCE(SUM': () => { calls.push('sum'); return { rows: [{ remaining: 12345 }] } },
    })
    const balance = await getActiveTokenPackBalance('t1')
    expect(calls).toEqual(['expire', 'sum'])
    expect(balance).toBe(12345)
  })

  it('returns 0 when no active packs remain', async () => {
    mockQueryByPrefix({
      "UPDATE token_packs SET status = 'expired'": () => ({ rows: [] }),
      'SELECT COALESCE(SUM': () => ({ rows: [{ remaining: 0 }] }),
    })
    expect(await getActiveTokenPackBalance('t1')).toBe(0)
  })
})

describe('consumeTokenPacks', () => {
  beforeEach(() => {
    queryMock.mockReset()
  })

  it('deducts from a single pack and marks it consumed when emptied', async () => {
    // 第一次扣满整个 5M 包 → consumed
    mockQueryByPrefix({
      'UPDATE token_packs t': () => ({
        rows: [{ deducted: 5_000_000 }],
      }),
    })
    const consumed = await consumeTokenPacks('t1', 5_000_000)
    expect(consumed).toBe(5_000_000)
  })

  it('cross-pack: drains earliest-expiry pack then the next one', async () => {
    // 第一轮扣 4M（第一个包剩余），第二轮扣 1M（第二个包）
    const deducted = [4_000_000, 1_000_000]
    mockQueryByPrefix({
      'UPDATE token_packs t': () => ({ rows: [{ deducted: deducted.shift() ?? 0 }] }),
    })
    const consumed = await consumeTokenPacks('t1', 5_000_000)
    expect(consumed).toBe(5_000_000)
    expect(queryMock).toHaveBeenCalledTimes(2)
  })

  it('stops when balance is insufficient (drains everything it can)', async () => {
    // 只有一个包且仅剩 2M：第一轮扣 2M 后无包可扣 → break
    const deducted = [2_000_000]
    mockQueryByPrefix({
      'UPDATE token_packs t': () => (deducted.length ? { rows: [{ deducted: deducted.shift() ?? 0 }] } : { rows: [] }),
    })
    const consumed = await consumeTokenPacks('t1', 5_000_000)
    expect(consumed).toBe(2_000_000)
  })

  it('returns 0 when there are no active packs', async () => {
    queryMock.mockResolvedValue({ rows: [] })
    expect(await consumeTokenPacks('t1', 100)).toBe(0)
  })

  it('is a no-op for non-positive tokens', async () => {
    expect(await consumeTokenPacks('t1', 0)).toBe(0)
    expect(await consumeTokenPacks('t1', -5)).toBe(0)
    expect(queryMock).not.toHaveBeenCalled()
  })
})

describe('listTokenPacks', () => {
  it('returns normalized pack rows', async () => {
    mockQueryByPrefix({
      'SELECT id, tokens': () => ({
        rows: [{ id: 'p1', tokens: 5_000_000, used_tokens: 1_000_000, status: 'active', expires_at: new Date('2026-09-28T00:00:00Z'), created_at: new Date('2026-08-29T00:00:00Z') }],
      }),
    })
    const list = await listTokenPacks('t1')
    expect(list[0]).toMatchObject({ id: 'p1', tokens: 5_000_000, usedTokens: 1_000_000, remaining: 4_000_000, status: 'active' })
  })
})
