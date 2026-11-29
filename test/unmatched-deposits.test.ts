// ---------------------------------------------------------------------------
// Actora Gateway — 未匹配入账人工处理单测（D6）
// 覆盖：列表筛选、认领补授套餐 / 额度包、重复认领与订单已结算拒绝、
//       套餐失效回滚、忽略处理。
// ---------------------------------------------------------------------------
import { describe, it, expect, vi, beforeEach } from 'vitest'

const queryMock = vi.hoisted(() => vi.fn())
const clientQueryMock = vi.hoisted(() => vi.fn())
const connectMock = vi.hoisted(() => vi.fn())
const releaseMock = vi.hoisted(() => vi.fn())
const applyPlanToTenantMock = vi.hoisted(() => vi.fn())
const grantCreditsTxMock = vi.hoisted(() => vi.fn())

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

vi.mock('../src/lib/db', () => ({
  getPool: () => ({ query: queryMock, connect: connectMock }),
}))
vi.mock('../src/services/platform-orders', () => ({ PlatformOrderError }))
vi.mock('../src/platform/services/tenant-store', () => ({ applyPlanToTenantRecord: applyPlanToTenantMock }))
vi.mock('../src/services/tenant-credits', () => ({ grantCreditsTx: grantCreditsTxMock }))

import {
  creditUnmatchedDeposit,
  dismissUnmatchedDeposit,
  listUnmatchedDeposits,
} from '../src/services/unmatched-deposits'

const ROW = {
  id: '7',
  chain: 'bsc',
  tx_hash: `0x${'ab'.repeat(32)}`,
  log_index: 0,
  from_address: '0x2222222222222222222222222222222222222222',
  to_address: '0xaaaabbbbccccddddeeeeffff0000111122223333',
  asset_symbol: 'USDC',
  units: '1500000',
  intent_id: 'plan-1',
  reason: 'underpaid',
  status: 'credited',
  note: '人工补授',
  resolved_at: '2026-11-13T10:30:00Z',
  resolved_by: 'ops',
  created_at: '2026-11-13T10:00:00Z',
}

const LOCKED = {
  id: '7',
  status: 'open',
  intent_id: 'plan-1',
  note: null,
  tenant_id: 'tenant-1',
  purpose: 'plan',
  order_status: 'created',
  metadata: { kind: 'plan', planId: '11111111-1111-1111-1111-111111111111', units: '500' },
}

function clientSequence(overrides: {
  locked?: Record<string, unknown> | null
  dupRows?: unknown[]
  updated?: Record<string, unknown> | null
} = {}) {
  const locked = overrides.locked === undefined ? LOCKED : overrides.locked
  const dupRows = overrides.dupRows ?? []
  const updated = overrides.updated === undefined ? ROW : overrides.updated
  clientQueryMock.mockImplementation(async (sql: string) => {
    const text = String(sql)
    if (text.includes('FOR UPDATE')) return { rows: locked ? [locked] : [] }
    if (text.includes("status = 'credited' AND id <>")) return { rows: dupRows }
    if (text.includes('UPDATE unmatched_deposits')) {
      return { rows: updated ? [updated] : [] }
    }
    return { rows: [] }
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  queryMock.mockReset()
  clientQueryMock.mockReset()
  connectMock.mockReset()
  releaseMock.mockReset()

  connectMock.mockResolvedValue({ query: clientQueryMock, release: releaseMock })
  applyPlanToTenantMock.mockResolvedValue({ tenantId: 'tenant-1', planSlug: 'pro' })
  grantCreditsTxMock.mockResolvedValue(true)
  clientSequence()
})

describe('listUnmatchedDeposits', () => {
  it('默认只看 open，limit 上限 200', async () => {
    queryMock.mockResolvedValue({ rows: [ROW] })
    const list = await listUnmatchedDeposits({ limit: 9999 })

    const [sql, params] = queryMock.mock.calls[0]
    expect(String(sql)).toContain('FROM unmatched_deposits')
    expect(params).toEqual(['open', 200])
    expect(list[0]).toMatchObject({ id: '7', status: 'credited', resolvedBy: 'ops' })
  })

  it('按 reason 过滤', async () => {
    queryMock.mockResolvedValue({ rows: [] })
    await listUnmatchedDeposits({ status: 'open', reason: 'wrong_chain' })

    const [sql, params] = queryMock.mock.calls[0]
    expect(String(sql)).toContain('AND reason = $3')
    expect(params).toEqual(['open', 50, 'wrong_chain'])
  })
})

describe('creditUnmatchedDeposit', () => {
  it('套餐订单 → 绑定套餐并标记 credited', async () => {
    const deposit = await creditUnmatchedDeposit({ id: '7', note: '人工补授', resolvedBy: 'ops' })

    expect(applyPlanToTenantMock).toHaveBeenCalledWith(
      'tenant-1',
      '11111111-1111-1111-1111-111111111111',
      { resetQuota: true, executor: expect.anything() },
    )
    const commit = clientQueryMock.mock.calls.find((c) => String(c[0]).trim() === 'COMMIT')
    expect(commit).toBeTruthy()
    expect(deposit.status).toBe('credited')
  })

  it('额度包订单 → 授予额度（intent_id 唯一幂等）', async () => {
    clientSequence({ locked: { ...LOCKED, purpose: 'pack', metadata: { kind: 'x402_settle', units: '500' } } })
    queryMock.mockResolvedValue({ rows: [ROW] })

    await creditUnmatchedDeposit({ id: '7' })

    expect(grantCreditsTxMock).toHaveBeenCalledWith(expect.anything(), {
      tenantId: 'tenant-1',
      kind: 'x402_settle',
      units: 500,
      source: 'pack',
      intentId: 'plan-1',
    })
    expect(applyPlanToTenantMock).not.toHaveBeenCalled()
  })

  it('记录不存在 → 404 并回滚', async () => {
    clientSequence({ locked: null })
    await expect(creditUnmatchedDeposit({ id: '9' })).rejects.toMatchObject({ status: 404 })
    const calls = clientQueryMock.mock.calls.map((c) => String(c[0]))
    expect(calls.some((sql) => sql.includes('ROLLBACK'))).toBe(true)
  })

  it('已处理过 → 409', async () => {
    clientSequence({ locked: { ...LOCKED, status: 'dismissed' } })
    await expect(creditUnmatchedDeposit({ id: '7' })).rejects.toMatchObject({ status: 409 })
  })

  it('无归属订单 → 409（只能忽略）', async () => {
    clientSequence({ locked: { ...LOCKED, intent_id: null, tenant_id: null } })
    await expect(creditUnmatchedDeposit({ id: '7' })).rejects.toMatchObject({ status: 409 })
  })

  it('订单已结算 → 409', async () => {
    clientSequence({ locked: { ...LOCKED, order_status: 'paid' } })
    await expect(creditUnmatchedDeposit({ id: '7' })).rejects.toMatchObject({ status: 409 })
  })

  it('同订单已有 credited 记录 → 409 防重复发放', async () => {
    clientSequence({ dupRows: [{ exists: 1 }] })
    await expect(creditUnmatchedDeposit({ id: '7' })).rejects.toMatchObject({ status: 409 })
    expect(applyPlanToTenantMock).not.toHaveBeenCalled()
  })

  it('套餐已失效 → 409 并回滚，行保持 open', async () => {
    applyPlanToTenantMock.mockResolvedValue(null)
    await expect(creditUnmatchedDeposit({ id: '7' })).rejects.toMatchObject({ status: 409 })

    const calls = clientQueryMock.mock.calls.map((c) => String(c[0]))
    expect(calls.some((sql) => sql.includes('ROLLBACK'))).toBe(true)
    expect(calls.some((sql) => sql.trim() === 'COMMIT')).toBe(false)
  })
})

describe('dismissUnmatchedDeposit', () => {
  it('标记 dismissed 并写审计', async () => {
    queryMock.mockResolvedValue({ rows: [ROW] })

    const deposit = await dismissUnmatchedDeposit({ id: '7', note: '金额过小', resolvedBy: 'ops' })

    const [sql, params] = queryMock.mock.calls[0]
    expect(String(sql)).toContain("status = 'dismissed'")
    expect(params).toEqual(['7', '金额过小', 'ops'])
    expect(deposit.status).toBe('credited') // 以库返回行为准
  })

  it('已处理过 → 409', async () => {
    queryMock
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ status: 'credited' }] })

    await expect(dismissUnmatchedDeposit({ id: '7' })).rejects.toMatchObject({ status: 409 })
  })

  it('记录不存在 → 404', async () => {
    queryMock.mockResolvedValueOnce({ rows: [] }).mockResolvedValueOnce({ rows: [] })

    await expect(dismissUnmatchedDeposit({ id: '7' })).rejects.toMatchObject({ status: 404 })
  })
})
