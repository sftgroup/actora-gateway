// Actora Gateway — 结算资产注册表单测（P0）
// 覆盖：链/角色过滤、符号大小写、未知资产、缓存与失效、脏行跳过、并发合并查询。
import { beforeEach, describe, expect, it, vi } from 'vitest'

const queryMock = vi.hoisted(() => vi.fn())

vi.mock('../src/lib/db', () => ({
  getPool: () => ({ query: queryMock }),
}))

import {
  clearSettlementAssetCache,
  getSettlementAsset,
  listSettlementAssets,
} from '../src/services/settlement-assets'

const USDC_BASE = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913'
const USDC_BSC = '0x8ac76a51cc950d9822d68b83fe1ad97b32cd580d'
const NATIVE = '0x0000000000000000000000000000000000000000'

const ROWS = [
  {
    chain: 'base',
    symbol: 'USDC',
    address: USDC_BASE,
    decimals: 6,
    min_units: '0',
    roles: ['per_call_402', 'direct', 'plan', 'pack'],
  },
  {
    chain: 'bsc',
    symbol: 'USDC',
    address: USDC_BSC,
    decimals: 18,
    min_units: '10000000000000000',
    roles: ['direct', 'plan', 'pack'],
  },
  {
    chain: 'base',
    symbol: 'NATIVE',
    address: NATIVE,
    decimals: 18,
    min_units: '0',
    roles: ['direct'],
  },
]

beforeEach(() => {
  clearSettlementAssetCache()
  queryMock.mockReset()
  queryMock.mockResolvedValue({ rows: ROWS })
})

describe('listSettlementAssets', () => {
  it('按链返回资产', async () => {
    const assets = await listSettlementAssets('base')
    expect(assets.map((a) => a.symbol)).toEqual(['USDC', 'NATIVE'])
    expect(assets[0]).toMatchObject({ chain: 'base', address: USDC_BASE, decimals: 6 })
  })

  it('按角色过滤：per_call_402 只命中 Base USDC', async () => {
    const assets = await listSettlementAssets('base', 'per_call_402')
    expect(assets).toHaveLength(1)
    expect(assets[0].symbol).toBe('USDC')

    expect(await listSettlementAssets('bsc', 'per_call_402')).toEqual([])
  })

  it('BSC USDC 按 18 位精度返回 min_units', async () => {
    const assets = await listSettlementAssets('bsc', 'direct')
    expect(assets).toHaveLength(1)
    expect(assets[0].decimals).toBe(18)
    expect(assets[0].minUnits).toBe(10_000_000_000_000_000n)
  })
})

describe('getSettlementAsset', () => {
  it('符号大小写不敏感', async () => {
    const asset = await getSettlementAsset('bsc', 'usdc')
    expect(asset).toMatchObject({ chain: 'bsc', symbol: 'USDC', address: USDC_BSC })
  })

  it('未注册资产返回 null', async () => {
    expect(await getSettlementAsset('bsc', 'USDT')).toBeNull()
  })
})

describe('缓存', () => {
  it('60s 内复用结果，只查一次库', async () => {
    await listSettlementAssets('base')
    await getSettlementAsset('bsc', 'USDC')
    expect(queryMock).toHaveBeenCalledTimes(1)
  })

  it('clearSettlementAssetCache 后重新查库', async () => {
    await listSettlementAssets('base')
    clearSettlementAssetCache()
    await listSettlementAssets('base')
    expect(queryMock).toHaveBeenCalledTimes(2)
  })

  it('并发调用合并为一次查询', async () => {
    await Promise.all([listSettlementAssets('base'), listSettlementAssets('bsc')])
    expect(queryMock).toHaveBeenCalledTimes(1)
  })
})

describe('脏行', () => {
  it('未知链 / 非法精度 / 空角色 / 非法 min_units 均跳过', async () => {
    queryMock.mockResolvedValueOnce({
      rows: [
        ...ROWS,
        { chain: 'solana', symbol: 'USDC', address: USDC_BASE, decimals: 6, min_units: '0', roles: ['direct'] },
        { chain: 'bsc', symbol: 'BAD1', address: USDC_BSC, decimals: 99, min_units: '0', roles: ['direct'] },
        { chain: 'bsc', symbol: 'BAD2', address: USDC_BSC, decimals: 18, min_units: '0', roles: [] },
        { chain: 'bsc', symbol: 'BAD3', address: USDC_BSC, decimals: 18, min_units: 'abc', roles: ['direct'] },
      ],
    })

    const base = await listSettlementAssets('base')
    expect(base.map((a) => a.symbol)).toEqual(['USDC', 'NATIVE'])

    expect(await getSettlementAsset('bsc', 'BAD1')).toBeNull()
    expect(await getSettlementAsset('bsc', 'BAD2')).toBeNull()
    expect(await getSettlementAsset('bsc', 'BAD3')).toBeNull()
  })
})
