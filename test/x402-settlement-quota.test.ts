// Actora Gateway — x402 结算配额单测
// 覆盖：租户/套餐解析、无套餐跳过、预占原子性（余量不足不插入）、
//       提交扣次 + 对账事件、预占缺失不重复扣、释放预占。
import { describe, it, expect, vi, beforeEach } from 'vitest'

const queryMock = vi.hoisted(() => vi.fn())
const clientQueryMock = vi.hoisted(() => vi.fn())
const connectMock = vi.hoisted(() => vi.fn())
const releaseMock = vi.hoisted(() => vi.fn())

vi.mock('../src/lib/db', () => ({
  getPool: () => ({ query: queryMock, connect: connectMock }),
}))

import {
  commitSettlement,
  getTenantSettlementQuota,
  loadSettlementQuota,
  releaseSettlement,
  reserveSettlement,
  type SettlementQuotaInfo,
} from '../src/services/x402-settlement-quota'

const QUOTA: SettlementQuotaInfo = {
  tenantId: 'tenant-1',
  included: 2000,
  used: 10,
  reserved: 2,
  remaining: 1988,
  credits: 0,
  periodStart: '2026-11-01',
  source: 'plan',
}

type SqlRow = Record<string, unknown>

/** 让事务客户端按 SQL 语义返回：用量行 / 包额度行 / 预占行。 */
function mockClient(handlers: {
  usage?: SqlRow
  credits?: SqlRow[]
  reservation?: SqlRow
} = {}) {
  clientQueryMock.mockImplementation(async (sql: string) => {
    if (sql.includes('FROM tenant_credits')) {
      return { rows: handlers.credits ?? [], rowCount: (handlers.credits ?? []).length }
    }
    if (sql.includes('FOR UPDATE')) {
      return { rows: handlers.usage ? [handlers.usage] : [] }
    }
    if (sql.includes('DELETE FROM x402_settlement_reservations') && sql.includes('RETURNING')) {
      return { rows: handlers.reservation ? [handlers.reservation] : [] }
    }
    return { rows: [], rowCount: 1 }
  })
}

function sqlCalls(): string[] {
  return clientQueryMock.mock.calls.map((call) => String(call[0]))
}

beforeEach(() => {
  queryMock.mockReset()
  clientQueryMock.mockReset()
  releaseMock.mockReset()
  connectMock.mockReset()
  connectMock.mockResolvedValue({ query: clientQueryMock, release: releaseMock })
})

describe('loadSettlementQuota', () => {
  it('按 agent.owner → 租户 → 套餐解析，remaining = included - used - reserved', async () => {
    queryMock.mockResolvedValue({
      rows: [{
        tenant_id: 'tenant-1',
        included: '2000',
        source: 'plan',
        period_start: '2026-11-01',
        used: '10',
        reserved: '2',
      }],
    })

    const quota = await loadSettlementQuota(12, 'base')

    expect(quota).toEqual(QUOTA)
    const [sql, params] = queryMock.mock.calls[0]
    expect(String(sql)).toContain('JOIN tenants')
    expect(String(sql)).toContain('LEFT JOIN plans')
    expect(String(sql)).toContain('x402_settlements_override')
    expect(params).toEqual([12, 'base'])
  })

  it('管理员 override 优先于套餐额度', async () => {
    queryMock.mockResolvedValue({
      rows: [{
        tenant_id: 'tenant-1',
        included: '5000',
        source: 'override',
        period_start: '2026-11-01',
        used: '10',
        reserved: '0',
      }],
    })

    const quota = await loadSettlementQuota(12, 'base')

    expect(quota?.included).toBe(5000)
    expect(quota?.source).toBe('override')
  })

  it('无套餐且无 override → null（调用方跳过配额检查）', async () => {
    queryMock.mockResolvedValue({
      rows: [{ tenant_id: 'tenant-1', included: null, source: null, period_start: '2026-11-01', used: '0', reserved: '0' }],
    })
    expect(await loadSettlementQuota(12, 'base')).toBeNull()
  })

  it('无租户行 → null', async () => {
    queryMock.mockResolvedValue({ rows: [] })
    expect(await loadSettlementQuota(12, 'base')).toBeNull()
  })

  it('包额度计入 remaining，并单列 credits', async () => {
    queryMock.mockResolvedValue({
      rows: [{
        tenant_id: 'tenant-1',
        included: '10',
        source: 'plan',
        period_start: '2026-11-01',
        used: '10',
        reserved: '0',
        credits: '500',
      }],
    })

    const quota = await loadSettlementQuota(12, 'base')

    expect(quota?.remaining).toBe(500)
    expect(quota?.credits).toBe(500)
    expect(quota?.included).toBe(10)
  })
})

describe('getTenantSettlementQuota', () => {
  it('按租户读取本月额度（与 gate 同口径）', async () => {
    queryMock.mockResolvedValue({
      rows: [{
        tenant_id: 'tenant-1',
        included: '2000',
        source: 'plan',
        period_start: '2026-11-01',
        used: '10',
        reserved: '2',
      }],
    })

    await expect(getTenantSettlementQuota('tenant-1')).resolves.toEqual(QUOTA)
    const [sql, params] = queryMock.mock.calls[0]
    expect(String(sql)).toContain('FROM tenants t')
    expect(String(sql)).toContain('x402_settlements_override')
    expect(params).toEqual(['tenant-1'])
  })

  it('未绑定套餐 → null', async () => {
    queryMock.mockResolvedValue({ rows: [] })
    await expect(getTenantSettlementQuota('tenant-1')).resolves.toBeNull()
  })
})

describe('reserveSettlement', () => {
  it('余量充足 → 插入预占并提交，返回 reservation id', async () => {
    mockClient({ usage: { included: '2000', used: '10', reserved: '2' } })

    const id = await reserveSettlement(QUOTA, 12)

    expect(id).toMatch(/^[0-9a-f-]{36}$/)
    expect(sqlCalls()).toContain('COMMIT')
    const insert = clientQueryMock.mock.calls.find((call) =>
      String(call[0]).includes('INSERT INTO x402_settlement_reservations'),
    )
    expect(insert).toBeTruthy()
    expect(insert?.[1]).toEqual([id, 'tenant-1', 12, '60', 'included'])
    expect(releaseMock).toHaveBeenCalledTimes(1)
  })

  it('套餐余量为 0 但包额度充足 → 扣包额度并插入 kind=pack 预占', async () => {
    mockClient({
      usage: { included: '10', used: '10', reserved: '0' },
      credits: [{ id: 7, remaining: '5' }],
    })

    const id = await reserveSettlement(QUOTA, 12)

    expect(id).toMatch(/^[0-9a-f-]{36}$/)
    expect(sqlCalls().some((sql) => sql.includes('FROM tenant_credits'))).toBe(true)
    const insert = clientQueryMock.mock.calls.find((call) =>
      String(call[0]).includes('INSERT INTO x402_settlement_reservations'),
    )
    expect(insert?.[1]).toEqual([id, 'tenant-1', 12, '60', 'pack'])
    expect(sqlCalls()).toContain('COMMIT')
  })

  it('套餐与包额度都耗尽 → 回滚，不插入', async () => {
    mockClient({ usage: { included: '10', used: '8', reserved: '2' }, credits: [] })

    const id = await reserveSettlement(QUOTA, 12)

    expect(id).toBeNull()
    expect(sqlCalls()).not.toContain('COMMIT')
    expect(sqlCalls().some((sql) => sql.includes('INSERT INTO x402_settlement_reservations'))).toBe(false)
    expect(releaseMock).toHaveBeenCalledTimes(1)
  })
})

describe('commitSettlement', () => {
  it('删除预占 → used + 1 → 写对账事件', async () => {
    mockClient({
      reservation: { tenant_id: 'tenant-1', period_start: '2026-11-01', agent_id: 12, kind: 'included' },
    })

    await commitSettlement('res-1', {
      chain: 'base',
      txHash: `0x${'ab'.repeat(32)}`,
      payer: '0xcc',
      payTo: '0xbb',
      amountWei: '10000',
    })

    const calls = clientQueryMock.mock.calls
    expect(String(calls[0][0])).toBe('BEGIN')
    expect(String(calls[1][0])).toContain('DELETE FROM x402_settlement_reservations')
    const update = calls.find((call) => String(call[0]).includes('UPDATE x402_settlement_usage'))
    expect(update?.[1]).toEqual(['tenant-1', '2026-11-01'])
    const event = calls.find((call) => String(call[0]).includes('INSERT INTO x402_settlement_events'))
    expect(event?.[1]).toEqual([
      'tenant-1',
      12,
      'base',
      `0x${'ab'.repeat(32)}`,
      '0xcc',
      '0xbb',
      '10000',
    ])
    expect(sqlCalls()).toContain('COMMIT')
  })

  it('包额度预占 → 只写事件，不再重复扣套餐次数', async () => {
    mockClient({
      reservation: { tenant_id: 'tenant-1', period_start: '2026-11-01', agent_id: 12, kind: 'pack' },
    })

    await commitSettlement('res-pack', {
      chain: 'base',
      txHash: `0x${'cd'.repeat(32)}`,
      payer: '0xcc',
      payTo: '0xbb',
      amountWei: '10000',
    })

    expect(sqlCalls().some((sql) => sql.includes('UPDATE x402_settlement_usage'))).toBe(false)
    expect(sqlCalls().some((sql) => sql.includes('INSERT INTO x402_settlement_events'))).toBe(true)
    expect(sqlCalls()).toContain('COMMIT')
  })

  it('预占不存在（重复提交/过期）→ 不扣次、不写事件', async () => {
    mockClient({ reservation: undefined })

    await commitSettlement('res-gone', {
      chain: 'base',
      txHash: '0xdead',
      payer: '0xcc',
      payTo: '0xbb',
      amountWei: '1',
    })

    expect(sqlCalls().some((sql) => sql.includes('UPDATE x402_settlement_usage'))).toBe(false)
    expect(sqlCalls().some((sql) => sql.includes('INSERT INTO x402_settlement_events'))).toBe(false)
    expect(sqlCalls()).toContain('COMMIT')
  })
})

describe('releaseSettlement', () => {
  it('套餐额度预占 → 只删除，不退款', async () => {
    mockClient({ reservation: { tenant_id: 'tenant-1', kind: 'included' } })

    await releaseSettlement('res-1')

    expect(sqlCalls().some((sql) => sql.includes('DELETE FROM x402_settlement_reservations'))).toBe(true)
    expect(sqlCalls().some((sql) => sql.includes('INSERT INTO tenant_credits'))).toBe(false)
    expect(sqlCalls()).toContain('COMMIT')
  })

  it('包额度预占 → 删除并退回 1 次包额度', async () => {
    mockClient({ reservation: { tenant_id: 'tenant-1', kind: 'pack' } })

    await releaseSettlement('res-pack')

    const refund = clientQueryMock.mock.calls.find((call) =>
      String(call[0]).includes('INSERT INTO tenant_credits'),
    )
    expect(refund).toBeTruthy()
    expect(refund?.[1]).toEqual(['tenant-1', 'x402_settle', '1', 'refund', null, null])
    expect(sqlCalls()).toContain('COMMIT')
  })
})
