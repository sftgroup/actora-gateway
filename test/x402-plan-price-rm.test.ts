// ---------------------------------------------------------------------------
// Actora Gateway — G4 订阅计划美元价副本读取（rm_plan_usd_prices）
// ---------------------------------------------------------------------------
// 覆盖：命中 / 无行 / 版本为空 / cents 非正整数 / stale 不变式 / 查询抛错。
// 所有失败都不得回源 plan_usd_prices，也不得抛给上层。
// ---------------------------------------------------------------------------
import { beforeEach, describe, expect, it, vi } from 'vitest'

const queryMock = vi.hoisted(() => vi.fn())
const warnMock = vi.hoisted(() => vi.fn())

vi.mock('../src/lib/db', () => ({ getPool: () => ({ query: queryMock }) }))
vi.mock('../src/services/chain-data-reader', () => ({
  log: { info: vi.fn(), warn: warnMock, error: vi.fn(), debug: vi.fn() },
}))

import { getPlanPriceForPay } from '../src/services/x402-plan-price-rm'

const SOURCE_AT = '2026-11-23T10:00:00.000Z'
const SYNCED_AT = '2026-11-23T10:00:01.000Z'

function row(overrides: Record<string, unknown> = {}) {
  return {
    price_usd_cents: 500,
    price_version: '1700000000000000',
    source_updated_at: SOURCE_AT,
    synced_at: SYNCED_AT,
    ...overrides,
  }
}

beforeEach(() => {
  queryMock.mockReset()
  warnMock.mockReset()
  queryMock.mockResolvedValue({ rows: [row()] })
})

describe('getPlanPriceForPay — 命中', () => {
  it('返回 cents 与 priceVersion，只读副本表', async () => {
    const result = await getPlanPriceForPay('bsc', 42, 7)

    expect(result).toEqual({ ok: true, cents: 500, priceVersion: '1700000000000000' })
    const [sql, params] = queryMock.mock.calls[0] as [string, unknown[]]
    expect(sql).toContain('rm_plan_usd_prices')
    expect(sql).not.toContain('FROM plan_usd_prices')
    expect(params).toEqual(['bsc', 42, 7])
  })
})

describe('getPlanPriceForPay — missing（fail-closed）', () => {
  it('无副本行 → missing', async () => {
    queryMock.mockResolvedValue({ rows: [] })
    expect(await getPlanPriceForPay('bsc', 42, 7)).toEqual({ ok: false, reason: 'missing' })
  })

  it('price_version 为空 → missing', async () => {
    for (const value of [null, undefined, '']) {
      queryMock.mockResolvedValue({ rows: [row({ price_version: value })] })
      expect(await getPlanPriceForPay('bsc', 42, 7)).toEqual({ ok: false, reason: 'missing' })
    }
  })

  it('cents 非正整数 → missing', async () => {
    for (const value of [0, -1, 'abc']) {
      queryMock.mockResolvedValue({ rows: [row({ price_usd_cents: value })] })
      expect(await getPlanPriceForPay('bsc', 42, 7)).toEqual({ ok: false, reason: 'missing' })
    }
  })
})

describe('getPlanPriceForPay — stale 不变式', () => {
  it('synced_at < source_updated_at → stale', async () => {
    queryMock.mockResolvedValue({
      rows: [row({ source_updated_at: SYNCED_AT, synced_at: SOURCE_AT })],
    })
    expect(await getPlanPriceForPay('bsc', 42, 7)).toEqual({ ok: false, reason: 'stale' })
  })
})

describe('getPlanPriceForPay — error', () => {
  it('查询抛错 → error，只记日志不外抛、不回源', async () => {
    queryMock.mockRejectedValue(new Error('connect ECONNREFUSED'))

    const result = await getPlanPriceForPay('bsc', 42, 7)

    expect(result).toEqual({ ok: false, reason: 'error' })
    expect(queryMock).toHaveBeenCalledTimes(1)
    expect(String(warnMock.mock.calls[0]?.[0] ?? '')).toContain('chain=bsc agentId=42 planId=7')
  })
})
