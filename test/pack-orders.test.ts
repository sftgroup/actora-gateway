// Actora Gateway — 额度包订单单测
// 覆盖：创建订单（金额折算 / 收款地址 / 资产白名单）、txHash 核销（授予额度 /
//       金额不足拒绝 / 重复提交幂等 / 过期拒绝）。
import { describe, it, expect, vi, beforeEach } from 'vitest'

const queryMock = vi.hoisted(() => vi.fn())
const clientQueryMock = vi.hoisted(() => vi.fn())
const connectMock = vi.hoisted(() => vi.fn())
const releaseMock = vi.hoisted(() => vi.fn())
const getSettlementAssetMock = vi.hoisted(() => vi.fn())
const getPackSkuMock = vi.hoisted(() => vi.fn())
const readErc20PaymentToMock = vi.hoisted(() => vi.fn())
const x402CollectorForMock = vi.hoisted(() => vi.fn())
const isDepositAddressEnabledMock = vi.hoisted(() => vi.fn(() => false))
const ensureDepositAddressMock = vi.hoisted(() => vi.fn())

vi.mock('../src/lib/db', () => ({
  getPool: () => ({ query: queryMock, connect: connectMock }),
}))
vi.mock('../src/services/settlement-assets', () => ({
  getSettlementAsset: getSettlementAssetMock,
}))
vi.mock('../src/services/pack-skus', () => ({ getPackSku: getPackSkuMock }))
vi.mock('../src/services/x402-direct', () => ({ readErc20PaymentTo: readErc20PaymentToMock }))
vi.mock('../src/services/chain-config', () => ({ x402CollectorFor: x402CollectorForMock }))
vi.mock('../src/services/chain-data-reader', () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}))
vi.mock('../src/services/deposit-addresses', () => ({
  isDepositAddressEnabled: isDepositAddressEnabledMock,
  ensureDepositAddress: ensureDepositAddressMock,
}))

import {
  confirmPackOrder,
  createPackOrder,
} from '../src/services/pack-orders'
import { PlatformOrderError } from '../src/services/platform-orders'

const PAY_TO = '0x1111111111111111111111111111111111111111'
const DEPOSIT = '0x3333333333333333333333333333333333333333'
const USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913'
const TX = `0x${'ab'.repeat(32)}`

const SETTLE_SKU = {
  sku: 'pack:settle_500',
  kind: 'x402_settle' as const,
  units: 500n,
  priceUsdCents: 900,
  features: {},
}

const ASSET = {
  chain: 'base' as const,
  symbol: 'USDC',
  address: USDC,
  decimals: 6,
  minUnits: 0n,
  roles: ['per_call_402', 'direct', 'plan', 'pack'],
}

function orderRow(overrides: Record<string, unknown> = {}) {
  return {
    intent_id: 'pack-1',
    tenant_id: 'tenant-1',
    sku: 'pack:settle_500',
    chain: 'base',
    asset_symbol: 'USDC',
    asset_decimals: 6,
    expected_units: '9000000',
    amount_wei: '9000000',
    payee: PAY_TO,
    status: 'created',
    paid_tx: null,
    paid_at: null,
    expires_at: new Date(Date.now() + 10 * 60_000),
    created_at: new Date('2026-11-12T00:00:00Z'),
    metadata: {
      kind: 'x402_settle',
      units: '500',
      priceUsdCents: 900,
      assetAddress: USDC,
    },
    ...overrides,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  queryMock.mockReset()
  clientQueryMock.mockReset()
  releaseMock.mockReset()
  connectMock.mockReset()

  getSettlementAssetMock.mockResolvedValue(ASSET)
  getPackSkuMock.mockResolvedValue(SETTLE_SKU)
  isDepositAddressEnabledMock.mockReturnValue(false)
  ensureDepositAddressMock.mockReset()
  x402CollectorForMock.mockReturnValue({ payTo: PAY_TO, priceWei: '0', maxAmountWei: '', source: 'per-chain' })
  readErc20PaymentToMock.mockResolvedValue({ payer: '0x2222222222222222222222222222222222222222', amount: 9_000_000n })

  connectMock.mockResolvedValue({ query: clientQueryMock, release: releaseMock })
  clientQueryMock.mockImplementation(async (sql: string) => {
    if (String(sql).includes('FOR UPDATE')) {
      return { rows: [{ status: 'created', paid_tx: null }], rowCount: 1 }
    }
    return { rows: [], rowCount: 1 }
  })
})

describe('createPackOrder', () => {
  it('按 SKU 美元价折算资产最小单位，并使用平台 x402 收款地址', async () => {
    queryMock.mockResolvedValue({ rows: [], rowCount: 1 })

    const order = await createPackOrder({ tenantId: 'tenant-1', sku: 'pack:settle_500', chain: 'base' })

    expect(order.intentId).toMatch(/^pack-[0-9a-f-]{36}$/)
    expect(order.asset.amount).toBe('9000000') // $9.00 × 6 位
    expect(order.payTo).toBe(PAY_TO)
    expect(order.kind).toBe('x402_settle')
    expect(order.units).toBe('500')

    const [sql, params] = queryMock.mock.calls[0]
    expect(String(sql)).toContain('INSERT INTO payment_intents')
    expect(params?.[5]).toBe(PAY_TO)
    expect(params?.[6]).toBe('tenant-1')
    expect(params?.[4]).toContain('"assetAddress":"' + USDC + '"')
  })

  it('SKU 不存在 → 404', async () => {
    getPackSkuMock.mockResolvedValue(null)

    await expect(
      createPackOrder({ tenantId: 'tenant-1', sku: 'pack:nope', chain: 'base' }),
    ).rejects.toMatchObject({ status: 404 })
  })

  it('资产不具备 pack 角色 → 409', async () => {
    getSettlementAssetMock.mockResolvedValue({ ...ASSET, roles: ['direct'] })

    await expect(
      createPackOrder({ tenantId: 'tenant-1', sku: 'pack:settle_500', chain: 'base' }),
    ).rejects.toMatchObject({ status: 409 })
    expect(queryMock).not.toHaveBeenCalled()
  })

  it('该链未配置收款地址 → 409', async () => {
    x402CollectorForMock.mockReturnValue(null)

    await expect(
      createPackOrder({ tenantId: 'tenant-1', sku: 'pack:settle_500', chain: 'bsc' }),
    ).rejects.toBeInstanceOf(PlatformOrderError)
    expect(queryMock).not.toHaveBeenCalled()
  })

  it('邮箱入口（开关开）分配订单专属地址并回写 payee', async () => {
    queryMock.mockResolvedValue({ rows: [], rowCount: 1 })
    isDepositAddressEnabledMock.mockReturnValue(true)
    ensureDepositAddressMock.mockResolvedValue({ address: DEPOSIT, walletId: 'w-1', created: true })

    const order = await createPackOrder({
      tenantId: 'tenant-1',
      sku: 'pack:settle_500',
      chain: 'base',
      depositAddress: true,
    })

    expect(order.payTo).toBe(DEPOSIT)
    expect(order.depositAddress).toBe(DEPOSIT)
    expect(order.scanIntervalSec).toBe(20)
    expect(ensureDepositAddressMock).toHaveBeenCalledWith({
      intentId: order.intentId,
      tenantId: 'tenant-1',
      chain: 'base',
      symbol: 'USDC',
    })
    const update = queryMock.mock.calls.find((c) => String(c[0]).includes('SET payee = $2'))
    expect(update?.[1]).toEqual([order.intentId, DEPOSIT])
  })

  it('邮箱入口但开关关闭 → 回落共享地址且不建址', async () => {
    queryMock.mockResolvedValue({ rows: [], rowCount: 1 })

    const order = await createPackOrder({
      tenantId: 'tenant-1',
      sku: 'pack:settle_500',
      chain: 'base',
      depositAddress: true,
    })

    expect(order.payTo).toBe(PAY_TO)
    expect(order.depositAddress).toBeUndefined()
    expect(ensureDepositAddressMock).not.toHaveBeenCalled()
  })
})

describe('confirmPackOrder', () => {
  it('链上转账有效 → CAS 置 paid 并授予额度', async () => {
    queryMock.mockResolvedValue({ rows: [orderRow()], rowCount: 1 })

    const result = await confirmPackOrder({ tenantId: 'tenant-1', intentId: 'pack-1', txHash: TX })

    expect(result.status).toBe('paid')
    expect(result.newlyPaid).toBe(true)
    expect(result.units).toBe('500')
    expect(readErc20PaymentToMock).toHaveBeenCalledWith(TX, 'base', USDC, PAY_TO, 9_000_000n)

    const update = clientQueryMock.mock.calls.find((c) =>
      String(c[0]).includes("SET status = 'paid'"),
    )
    expect(update).toBeTruthy()
    const grant = clientQueryMock.mock.calls.find((c) =>
      String(c[0]).includes('INSERT INTO tenant_credits'),
    )
    expect(grant?.[1]).toEqual(['tenant-1', 'x402_settle', '500', 'pack', 'pack-1', null])
  })

  it('金额不足 / 非本收款方 → 422，不落库', async () => {
    queryMock.mockResolvedValue({ rows: [orderRow()], rowCount: 1 })
    readErc20PaymentToMock.mockResolvedValue(null)

    await expect(
      confirmPackOrder({ tenantId: 'tenant-1', intentId: 'pack-1', txHash: TX }),
    ).rejects.toMatchObject({ status: 422 })
    expect(connectMock).not.toHaveBeenCalled()
  })

  it('同一 txHash 重复提交 → 幂等成功且不重复授予', async () => {
    queryMock.mockResolvedValue({
      rows: [orderRow({ status: 'paid', paid_tx: TX, paid_at: new Date('2026-11-12T01:00:00Z') })],
      rowCount: 1,
    })

    const result = await confirmPackOrder({ tenantId: 'tenant-1', intentId: 'pack-1', txHash: TX })

    expect(result.newlyPaid).toBe(false)
    expect(result.paidAt).toBe('2026-11-12T01:00:00.000Z')
    expect(connectMock).not.toHaveBeenCalled()
    expect(readErc20PaymentToMock).not.toHaveBeenCalled()
  })

  it('订单已过期 → 409 并标记 expired', async () => {
    queryMock.mockResolvedValue({
      rows: [orderRow({ expires_at: new Date(Date.now() - 1000) })],
      rowCount: 1,
    })

    await expect(
      confirmPackOrder({ tenantId: 'tenant-1', intentId: 'pack-1', txHash: TX }),
    ).rejects.toMatchObject({ status: 409 })

    const expire = queryMock.mock.calls.find((c) =>
      String(c[0]).includes("SET status = 'expired'"),
    )
    expect(expire).toBeTruthy()
  })

  it('越权访问他人订单 → 404', async () => {
    queryMock.mockResolvedValue({ rows: [], rowCount: 0 })

    await expect(
      confirmPackOrder({ tenantId: 'tenant-2', intentId: 'pack-1', txHash: TX }),
    ).rejects.toMatchObject({ status: 404 })
  })
})
