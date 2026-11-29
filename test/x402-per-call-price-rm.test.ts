// ---------------------------------------------------------------------------
// Actora Gateway — G4 按次定价副本读取（rm_agent_listing_prices）
// ---------------------------------------------------------------------------
// 覆盖：命中 / 无行 / 非 per_call / cents 非法 / 版本为空 / stale 不变式 /
// 查询抛错 / 中心化 Agent 映射。所有失败都不得回源 agent_listings，也不得抛给上层。
// ---------------------------------------------------------------------------
import { beforeEach, describe, expect, it, vi } from 'vitest'

const queryMock = vi.hoisted(() => vi.fn())
const warnMock = vi.hoisted(() => vi.fn())

vi.mock('../src/lib/db', () => ({ getPool: () => ({ query: queryMock }) }))
vi.mock('../src/services/chain-data-reader', () => ({
  log: { info: vi.fn(), warn: warnMock, error: vi.fn(), debug: vi.fn() },
}))

import { getPerCallPriceForPay } from '../src/services/x402-per-call-price-rm'

const SOURCE_AT = '2026-11-23T10:00:00.000Z'
const SYNCED_AT = '2026-11-23T10:00:01.000Z'

function row(overrides: Record<string, unknown> = {}) {
  return {
    price_usd_cents: 500,
    pricing_type: 'per_call',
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

describe('getPerCallPriceForPay — 命中', () => {
  it('返回 cents 与 priceVersion，只读副本表', async () => {
    const result = await getPerCallPriceForPay('base', 42)

    expect(result).toEqual({ ok: true, cents: 500, priceVersion: '1700000000000000' })
    const [sql, params] = queryMock.mock.calls[0] as [string, unknown[]]
    expect(sql).toContain('rm_agent_listing_prices')
    expect(sql).not.toContain('FROM agent_listings')
    expect(params).toEqual(['base', 42])
  })

  it('中心化 Agent（负 ID）读 chain=central 的副本行', async () => {
    await getPerCallPriceForPay('base', -2)

    expect(queryMock.mock.calls[0]?.[1]).toEqual(['central', -2])
  })

  it('agentId 非法（0 / 小数）→ missing，不查库', async () => {
    expect(await getPerCallPriceForPay('base', 0)).toEqual({ ok: false, reason: 'missing' })
    expect(await getPerCallPriceForPay('base', 1.5)).toEqual({ ok: false, reason: 'missing' })
    expect(queryMock).not.toHaveBeenCalled()
  })
})

describe('getPerCallPriceForPay — missing（fail-closed）', () => {
  it('无副本行 → missing', async () => {
    queryMock.mockResolvedValue({ rows: [] })
    expect(await getPerCallPriceForPay('base', 42)).toEqual({ ok: false, reason: 'missing' })
  })

  it('pricing_type 非 per_call（subscription / free / null）→ missing', async () => {
    for (const value of ['subscription', 'free', null]) {
      queryMock.mockResolvedValue({ rows: [row({ pricing_type: value })] })
      expect(await getPerCallPriceForPay('base', 42)).toEqual({ ok: false, reason: 'missing' })
    }
  })

  it('price_version 为空 → missing', async () => {
    for (const value of [null, undefined, '']) {
      queryMock.mockResolvedValue({ rows: [row({ price_version: value })] })
      expect(await getPerCallPriceForPay('base', 42)).toEqual({ ok: false, reason: 'missing' })
    }
  })

  it('cents 非正整数 / 超上限 → missing', async () => {
    for (const value of [0, -1, 'abc', 10_000_001]) {
      queryMock.mockResolvedValue({ rows: [row({ price_usd_cents: value })] })
      expect(await getPerCallPriceForPay('base', 42)).toEqual({ ok: false, reason: 'missing' })
    }
  })
})

describe('getPerCallPriceForPay — stale 不变式', () => {
  it('synced_at < source_updated_at → stale', async () => {
    queryMock.mockResolvedValue({
      rows: [row({ source_updated_at: SYNCED_AT, synced_at: SOURCE_AT })],
    })
    expect(await getPerCallPriceForPay('base', 42)).toEqual({ ok: false, reason: 'stale' })
  })
})

describe('getPerCallPriceForPay — error', () => {
  it('查询抛错 → error，只记日志不外抛、不回源', async () => {
    queryMock.mockRejectedValue(new Error('connect ECONNREFUSED'))

    const result = await getPerCallPriceForPay('base', 42)

    expect(result).toEqual({ ok: false, reason: 'error' })
    expect(queryMock).toHaveBeenCalledTimes(1)
    expect(String(warnMock.mock.calls[0]?.[0] ?? '')).toContain('chain=base agentId=42')
  })
})
