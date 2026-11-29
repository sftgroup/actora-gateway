// ---------------------------------------------------------------------------
// Actora Gateway — 平台套餐链上订单单测（P5）
// 覆盖：创建订单（美元价折精度 / plan 角色 / 收款地址）、txHash 核销
//       （绑定套餐 / 金额不足 / 幂等 / 过期 / 套餐失效回滚）。
// ---------------------------------------------------------------------------
import { describe, it, expect, vi, beforeEach } from 'vitest'

const queryMock = vi.hoisted(() => vi.fn())
const clientQueryMock = vi.hoisted(() => vi.fn())
const connectMock = vi.hoisted(() => vi.fn())
const releaseMock = vi.hoisted(() => vi.fn())
const getSettlementAssetMock = vi.hoisted(() => vi.fn())
const readErc20PaymentToMock = vi.hoisted(() => vi.fn())
const x402CollectorForMock = vi.hoisted(() => vi.fn())
const applyPlanToTenantMock = vi.hoisted(() => vi.fn())
const isDepositAddressEnabledMock = vi.hoisted(() => vi.fn(() => false))
const ensureDepositAddressMock = vi.hoisted(() => vi.fn())

vi.mock('../src/lib/db', () => ({
  getPool: () => ({ query: queryMock, connect: connectMock }),
}))
vi.mock('../src/services/settlement-assets', () => ({
  getSettlementAsset: getSettlementAssetMock,
}))
vi.mock('../src/services/x402-direct', () => ({ readErc20PaymentTo: readErc20PaymentToMock }))
vi.mock('../src/services/chain-config', () => ({ x402CollectorFor: x402CollectorForMock }))
vi.mock('../src/platform/services/tenant-store', () => ({ applyPlanToTenantRecord: applyPlanToTenantMock }))
vi.mock('../src/services/chain-data-reader', () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}))
vi.mock('../src/services/deposit-addresses', () => ({
  isDepositAddressEnabled: isDepositAddressEnabledMock,
  ensureDepositAddress: ensureDepositAddressMock,
}))

import { confirmPlanOrder, createPlanOrder, getPlanOrder } from '../src/services/plan-orders'
import { tenantAlertsPort } from '../src/services/user-alerts'
import { bindTenantAlertsPort } from '../src/shared/contracts'

const PAY_TO = '0x1111111111111111111111111111111111111111'
const DEPOSIT = '0x3333333333333333333333333333333333333333'
const USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913'
const TX = `0x${'ab'.repeat(32)}`
const PLAN_ID = '11111111-1111-1111-1111-111111111111'

const ASSET = {
  chain: 'base' as const,
  symbol: 'USDC',
  address: USDC,
  decimals: 6,
  minUnits: 0n,
  roles: ['per_call_402', 'direct', 'plan', 'pack'] as const,
}

function planRow(overrides: Record<string, unknown> = {}) {
  return { id: PLAN_ID, slug: 'pro', price_monthly: '29', ...overrides }
}

function orderRow(overrides: Record<string, unknown> = {}) {
  return {
    intent_id: 'plan-1',
    tenant_id: 'tenant-1',
    sku: null,
    chain: 'base',
    asset_symbol: 'USDC',
    asset_decimals: 6,
    expected_units: '29000000',
    amount_wei: '29000000',
    payee: PAY_TO,
    status: 'created',
    paid_tx: null,
    paid_at: null,
    expires_at: new Date(Date.now() + 10 * 60_000),
    created_at: new Date('2026-11-12T00:00:00Z'),
    metadata: {
      kind: 'plan',
      planId: PLAN_ID,
      planSlug: 'pro',
      priceUsdCents: 2900,
      assetAddress: USDC,
    },
    ...overrides,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  // 序3c 切端口后 platform-orders 经 tenantAlertsPort() 取实现；绑真实 provider，
  // db 仍 mock，行为与切源前一致。
  bindTenantAlertsPort(tenantAlertsPort)
  queryMock.mockReset()
  clientQueryMock.mockReset()
  releaseMock.mockReset()
  connectMock.mockReset()

  getSettlementAssetMock.mockResolvedValue({ ...ASSET, roles: [...ASSET.roles] })
  isDepositAddressEnabledMock.mockReturnValue(false)
  ensureDepositAddressMock.mockReset()
  x402CollectorForMock.mockReturnValue({ payTo: PAY_TO, priceWei: '0', maxAmountWei: '', source: 'per-chain' })
  readErc20PaymentToMock.mockResolvedValue({ payer: '0x2222222222222222222222222222222222222222', amount: 29_000_000n })
  applyPlanToTenantMock.mockResolvedValue({
    tenantId: 'tenant-1',
    planSlug: 'pro',
    quotaDaily: '500000',
    rateLimitRpm: 30,
    maxConcurrent: 3,
  })

  connectMock.mockResolvedValue({ query: clientQueryMock, release: releaseMock })
  clientQueryMock.mockImplementation(async (sql: string) => {
    if (String(sql).includes('FOR UPDATE')) {
      return { rows: [{ status: 'created', paid_tx: null }], rowCount: 1 }
    }
    return { rows: [], rowCount: 1 }
  })
})

describe('createPlanOrder', () => {
  it('按套餐美元价折算资产最小单位，并使用平台 x402 收款地址', async () => {
    queryMock.mockResolvedValue({ rows: [planRow()], rowCount: 1 })

    const order = await createPlanOrder({ tenantId: 'tenant-1', planId: PLAN_ID, chain: 'base' })

    expect(order.intentId).toMatch(/^plan-[0-9a-f-]{36}$/)
    expect(order.asset.amount).toBe('29000000') // $29.00 × 6 位
    expect(order.priceUsdCents).toBe(2900)
    expect(order.payTo).toBe(PAY_TO)
    expect(order.planSlug).toBe('pro')

    const insert = queryMock.mock.calls.find((c) => String(c[0]).includes('INSERT INTO payment_intents'))
    expect(insert).toBeTruthy()
    expect(insert?.[1]?.[6]).toBe('tenant-1')
    expect(insert?.[1]?.[7]).toBe('plan')
    expect(insert?.[1]?.[4]).toContain('"planId":"' + PLAN_ID + '"')
  })

  it('BSC USDT（18 位）按精度折算', async () => {
    queryMock.mockResolvedValue({ rows: [planRow()], rowCount: 1 })
    getSettlementAssetMock.mockResolvedValue({
      ...ASSET,
      chain: 'bsc',
      symbol: 'USDT',
      decimals: 18,
    })

    const order = await createPlanOrder({
      tenantId: 'tenant-1',
      planId: PLAN_ID,
      chain: 'bsc',
      symbol: 'USDT',
    })

    expect(order.asset.amount).toBe('29000000000000000000')
    expect(order.asset.symbol).toBe('USDT')
  })

  it('套餐不存在 / 未定价 → 404 且不落库', async () => {
    queryMock.mockResolvedValue({ rows: [], rowCount: 0 })

    await expect(
      createPlanOrder({ tenantId: 'tenant-1', planId: PLAN_ID, chain: 'base' }),
    ).rejects.toMatchObject({ status: 404 })
    expect(queryMock).toHaveBeenCalledTimes(1)
  })

  it('非法 planId 直接 404，不查库', async () => {
    await expect(
      createPlanOrder({ tenantId: 'tenant-1', planId: '../etc/passwd', chain: 'base' }),
    ).rejects.toMatchObject({ status: 404 })
    expect(queryMock).not.toHaveBeenCalled()
  })

  it('资产不具备 plan 角色 → 409', async () => {
    queryMock.mockResolvedValue({ rows: [planRow()], rowCount: 1 })
    getSettlementAssetMock.mockResolvedValue({ ...ASSET, roles: ['pack'] })

    await expect(
      createPlanOrder({ tenantId: 'tenant-1', planId: PLAN_ID, chain: 'base' }),
    ).rejects.toMatchObject({ status: 409 })
  })

  it('该链未配置收款地址 → 409', async () => {
    queryMock.mockResolvedValue({ rows: [planRow()], rowCount: 1 })
    x402CollectorForMock.mockReturnValue(null)

    await expect(
      createPlanOrder({ tenantId: 'tenant-1', planId: PLAN_ID, chain: 'bsc' }),
    ).rejects.toMatchObject({ status: 409 })
  })

  it('邮箱入口（开关开）分配订单专属地址并回写 payee', async () => {
    queryMock.mockResolvedValue({ rows: [planRow()], rowCount: 1 })
    isDepositAddressEnabledMock.mockReturnValue(true)
    ensureDepositAddressMock.mockResolvedValue({ address: DEPOSIT, walletId: 'w-1', created: true })

    const order = await createPlanOrder({
      tenantId: 'tenant-1',
      planId: PLAN_ID,
      chain: 'base',
      depositAddress: true,
    })

    expect(order.payTo).toBe(DEPOSIT)
    expect(order.depositAddress).toBe(DEPOSIT)
    expect(order.scanIntervalSec).toBe(20)
    // 建址不再依赖平台共享地址
    expect(x402CollectorForMock).not.toHaveBeenCalled()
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
    queryMock.mockResolvedValue({ rows: [planRow()], rowCount: 1 })

    const order = await createPlanOrder({
      tenantId: 'tenant-1',
      planId: PLAN_ID,
      chain: 'base',
      depositAddress: true,
    })

    expect(order.payTo).toBe(PAY_TO)
    expect(order.depositAddress).toBeUndefined()
    expect(order.scanIntervalSec).toBeUndefined()
    expect(ensureDepositAddressMock).not.toHaveBeenCalled()
  })

  it('钱包入口（不传 depositAddress）不建址，即使开关已开', async () => {
    queryMock.mockResolvedValue({ rows: [planRow()], rowCount: 1 })
    isDepositAddressEnabledMock.mockReturnValue(true)

    const order = await createPlanOrder({ tenantId: 'tenant-1', planId: PLAN_ID, chain: 'base' })

    expect(order.payTo).toBe(PAY_TO)
    expect(order.depositAddress).toBeUndefined()
    expect(ensureDepositAddressMock).not.toHaveBeenCalled()
  })

  it('建址失败 → 503 透传，订单已落库但不改写 payee', async () => {
    queryMock.mockResolvedValue({ rows: [planRow()], rowCount: 1 })
    isDepositAddressEnabledMock.mockReturnValue(true)
    ensureDepositAddressMock.mockRejectedValue(
      Object.assign(new Error('deposit address provider is not configured'), { status: 503 }),
    )

    await expect(
      createPlanOrder({ tenantId: 'tenant-1', planId: PLAN_ID, chain: 'base', depositAddress: true }),
    ).rejects.toMatchObject({ status: 503 })

    expect(queryMock.mock.calls.some((c) => String(c[0]).includes('SET payee = $2'))).toBe(false)
    const insert = queryMock.mock.calls.find((c) => String(c[0]).includes('INSERT INTO payment_intents'))
    expect(insert?.[1]?.[5]).toBe('') // 占位空收款方，前端拿不到平台共享地址
  })
})

describe('getPlanOrder', () => {
  it('读订单（公开入口不传 tenantId）', async () => {
    queryMock.mockResolvedValue({ rows: [orderRow()], rowCount: 1 })

    const view = await getPlanOrder('plan-1')

    expect(view?.status).toBe('created')
    expect(view?.asset.amount).toBe('29000000')
    expect(String(queryMock.mock.calls[0][0])).not.toContain('tenant_id = $3')
  })

  it('不存在 → null', async () => {
    queryMock.mockResolvedValue({ rows: [], rowCount: 0 })
    await expect(getPlanOrder('plan-x')).resolves.toBeNull()
  })
})

describe('confirmPlanOrder', () => {
  it('链上转账有效 → CAS 置 paid 并绑定套餐', async () => {
    queryMock.mockResolvedValue({ rows: [orderRow()], rowCount: 1 })

    const result = await confirmPlanOrder({ intentId: 'plan-1', txHash: TX })

    expect(result.status).toBe('paid')
    expect(result.newlyPaid).toBe(true)
    expect(result.tenantId).toBe('tenant-1')
    expect(result.planSlug).toBe('pro')

    expect(readErc20PaymentToMock).toHaveBeenCalledWith(TX, 'base', USDC, PAY_TO, 29_000_000n)
    expect(applyPlanToTenantMock).toHaveBeenCalledWith('tenant-1', PLAN_ID, {
      resetQuota: true,
      executor: expect.anything(),
    })
    const update = clientQueryMock.mock.calls.find((c) =>
      String(c[0]).includes("SET status = 'paid'"),
    )
    expect(update).toBeTruthy()
  })

  it('核销时套餐已停用 → 409 并回滚', async () => {
    queryMock.mockResolvedValue({ rows: [orderRow()], rowCount: 1 })
    applyPlanToTenantMock.mockResolvedValue(null)

    await expect(confirmPlanOrder({ intentId: 'plan-1', txHash: TX }))
      .rejects.toMatchObject({ status: 409 })

    const calls = clientQueryMock.mock.calls.map((c) => String(c[0]))
    expect(calls.some((sql) => sql.includes('ROLLBACK'))).toBe(true)
    expect(calls.some((sql) => sql.trim() === 'COMMIT')).toBe(false)
  })

  it('金额不足 / 非本收款方 → 422，不落库', async () => {
    queryMock.mockResolvedValue({ rows: [orderRow()], rowCount: 1 })
    readErc20PaymentToMock.mockResolvedValue(null)

    await expect(confirmPlanOrder({ intentId: 'plan-1', txHash: TX }))
      .rejects.toMatchObject({ status: 422 })
    expect(connectMock).not.toHaveBeenCalled()
    expect(applyPlanToTenantMock).not.toHaveBeenCalled()
  })

  it('同一 txHash 重复提交 → 幂等成功且不重复绑定', async () => {
    queryMock.mockResolvedValue({
      rows: [orderRow({ status: 'paid', paid_tx: TX, paid_at: new Date('2026-11-12T01:00:00Z') })],
      rowCount: 1,
    })

    const result = await confirmPlanOrder({ intentId: 'plan-1', txHash: TX })

    expect(result.newlyPaid).toBe(false)
    expect(result.paidAt).toBe('2026-11-12T01:00:00.000Z')
    expect(connectMock).not.toHaveBeenCalled()
    expect(applyPlanToTenantMock).not.toHaveBeenCalled()
  })

  it('订单过期 → 409 并标记 expired', async () => {
    queryMock.mockResolvedValue({
      rows: [orderRow({ expires_at: new Date(Date.now() - 1000) })],
      rowCount: 1,
    })

    await expect(confirmPlanOrder({ intentId: 'plan-1', txHash: TX }))
      .rejects.toMatchObject({ status: 409 })

    expect(
      queryMock.mock.calls.some((c) => String(c[0]).includes("SET status = 'expired'")),
    ).toBe(true)
  })

  it('txHash 格式非法 → 400，不查库', async () => {
    await expect(confirmPlanOrder({ intentId: 'plan-1', txHash: '0x1234' }))
      .rejects.toMatchObject({ status: 400 })
    expect(queryMock).not.toHaveBeenCalled()
  })
})
