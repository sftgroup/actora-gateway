// ---------------------------------------------------------------------------
// Actora Gateway — Keel listing 增量对账
// ---------------------------------------------------------------------------
// 覆盖：墓碑失效本地 payee、approved 不动、游标推进、Keel 异常不外抛。
// ---------------------------------------------------------------------------
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const dbMock = vi.hoisted(() => ({ query: vi.fn() }))
vi.mock('../src/lib/db', () => ({ getPool: () => dbMock }))
vi.mock('../src/lib/instance', () => ({ isPrimaryInstance: () => true }))

const keelMock = vi.hoisted(() => ({ listMyListingsSince: vi.fn() }))
vi.mock('../src/services/keel-listings', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/services/keel-listings')>()
  return { ...actual, listMyListingsSince: keelMock.listMyListingsSince }
})

import { config } from '../src/config'
import { runX402ListingReconcile } from '../src/services/x402-listing-reconcile'

const SINCE = '2026-11-12T00:00:00.000Z'
const BASE = {
  payTo: '0x70997970c51812dc3a010c7d01b50e0d17dc79c8',
  network: 'eip155:8453',
  asset: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913',
}

let originalKey: string

beforeEach(() => {
  originalKey = config.keelX402PaymentsKey
  config.keelX402PaymentsKey = 'sk_test'
  dbMock.query.mockReset()
  keelMock.listMyListingsSince.mockReset()
})

afterEach(() => {
  config.keelX402PaymentsKey = originalKey
})

describe('runX402ListingReconcile', () => {
  it('墓碑（status=deleted）→ 本地 payee 失效（x402 停用，不回落平台）', async () => {
    dbMock.query
      .mockResolvedValueOnce({ rows: [{ since: new Date(SINCE) }] })
      .mockResolvedValueOnce({ rowCount: 1 })
      .mockResolvedValueOnce({ rows: [] })
    keelMock.listMyListingsSince.mockResolvedValue({
      listings: [
        {
          ...BASE,
          id: 'a22c9c58e2229ee2ca86f41d4446d137',
          status: 'deleted',
          deletedAt: '2026-11-12T01:00:00.000Z',
        },
      ],
      total: 1,
      maxCursor: '2026-11-12T01:00:00.000Z',
    })

    const summary = await runX402ListingReconcile()

    expect(summary).toEqual({
      scanned: 1,
      invalidated: 1,
      cursor: '2026-11-12T01:00:00.000Z',
    })
    const [updateSql, updateParams] = dbMock.query.mock.calls[1]
    expect(updateSql).toContain('SET x402_pay_to_verified = FALSE')
    expect(updateParams).toEqual(['deleted', 'a22c9c58e2229ee2ca86f41d4446d137'])

    const [cursorSql, cursorParams] = dbMock.query.mock.calls[2]
    expect(cursorSql).toContain('INSERT INTO x402_listing_cursor')
    expect(cursorParams).toEqual(['2026-11-12T01:00:00.000Z'])
    expect(keelMock.listMyListingsSince).toHaveBeenCalledWith(SINCE, { limit: 200, offset: 0 })
  })

  it('approved 条目 → 不改 tenants，只推进游标', async () => {
    dbMock.query
      .mockResolvedValueOnce({ rows: [{ since: SINCE }] })
      .mockResolvedValueOnce({ rows: [] })
    keelMock.listMyListingsSince.mockResolvedValue({
      listings: [{ ...BASE, id: 'lst-1', status: 'approved', updatedAt: '2026-11-12T02:00:00.000Z' }],
      total: 1,
      maxCursor: '2026-11-12T02:00:00.000Z',
    })

    const summary = await runX402ListingReconcile()

    expect(summary).toEqual({ scanned: 1, invalidated: 0, cursor: '2026-11-12T02:00:00.000Z' })
    expect(dbMock.query).toHaveBeenCalledTimes(2)
    expect(dbMock.query.mock.calls[0][0]).toContain('SELECT since FROM x402_listing_cursor')
    expect(dbMock.query.mock.calls[1][0]).toContain('INSERT INTO x402_listing_cursor')
  })

  it('无游标行 → 回看 24 小时（不跳过部署前的删除）', async () => {
    dbMock.query
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] })
    keelMock.listMyListingsSince.mockResolvedValue({ listings: [], total: 0, maxCursor: null })

    const summary = await runX402ListingReconcile()

    const sinceArg = keelMock.listMyListingsSince.mock.calls[0][0] as string
    const lookbackMs = Date.now() - new Date(sinceArg).getTime()
    expect(lookbackMs).toBeGreaterThan(23 * 3600_000)
    expect(lookbackMs).toBeLessThan(25 * 3600_000)
    expect(summary?.invalidated).toBe(0)
    // 无变更 → 不写游标
    expect(dbMock.query).toHaveBeenCalledTimes(1)
  })

  it('Keel 异常 → 返回 null，不外抛、不写库', async () => {
    dbMock.query.mockResolvedValueOnce({ rows: [{ since: SINCE }] })
    keelMock.listMyListingsSince.mockRejectedValue(new Error('keel down'))

    await expect(runX402ListingReconcile()).resolves.toBeNull()
    expect(dbMock.query).toHaveBeenCalledTimes(1)
  })

  it('未配置 Keel key → 直接跳过', async () => {
    config.keelX402PaymentsKey = ''

    await expect(runX402ListingReconcile()).resolves.toBeNull()
    expect(dbMock.query).not.toHaveBeenCalled()
  })
})
