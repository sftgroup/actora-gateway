// Actora Gateway — P9 平台订单对账单测
// 覆盖：四类差异识别、按类型聚合告警、无差异不推送。
import { describe, it, expect, vi, beforeEach } from 'vitest'

const sendAlertMock = vi.hoisted(() => vi.fn())
const queryMock = vi.hoisted(() => vi.fn())

vi.mock('../src/services/alert-channel', () => ({ sendAlert: sendAlertMock }))
vi.mock('../src/lib/db', () => ({ getPool: () => ({ query: queryMock }) }))

import {
  findPlatformOrderDiscrepancies,
  runPlatformOrderReconcile,
} from '../src/services/platform-order-reconcile'

beforeEach(() => {
  sendAlertMock.mockReset().mockResolvedValue(undefined)
  queryMock.mockReset().mockResolvedValue({ rows: [] })
})

describe('findPlatformOrderDiscrepancies', () => {
  it('识别 paid 未授予 / 额度缺失 / 额度不一致 / 孤立额度', async () => {
    const executor = {
      query: vi.fn(async (sql: string) => {
        if (sql.includes('granted_at IS NULL')) {
          return { rows: [{ intent_id: 'pack-1', tenant_id: 't-1', purpose: 'pack', paid_at: new Date() }] }
        }
        if (sql.includes('LEFT JOIN tenant_credits')) {
          return { rows: [{ intent_id: 'pack-2', tenant_id: 't-1', units: '500' }] }
        }
        if (sql.includes('tc.units::text <>')) {
          return { rows: [{ intent_id: 'pack-3', tenant_id: 't-1', granted_units: '400', expected_units: '500' }] }
        }
        if (sql.includes("tc.source = 'pack'")) {
          return { rows: [{ intent_id: 'pack-4', tenant_id: 't-1', units: '100', order_status: 'expired' }] }
        }
        return { rows: [] }
      }),
    }

    const result = await findPlatformOrderDiscrepancies(executor, 10)

    expect(result.map((d) => d.type)).toEqual([
      'paid_missing_grant',
      'pack_credit_missing',
      'pack_credit_mismatch',
      'pack_credit_orphan',
    ])
    expect(result[2].detail).toContain('granted 400')
    expect(result[3].detail).toContain('order status=expired')
  })
})

describe('runPlatformOrderReconcile', () => {
  it('按差异类型聚合并推送统一告警', async () => {
    queryMock.mockImplementation(async (sql: string) => {
      if (sql.includes('granted_at IS NULL')) {
        return {
          rows: [
            { intent_id: 'pack-1', tenant_id: 't-1', purpose: 'pack', paid_at: new Date() },
            { intent_id: 'plan-2', tenant_id: 't-1', purpose: 'plan', paid_at: new Date() },
          ],
        }
      }
      return { rows: [] }
    })

    const result = await runPlatformOrderReconcile()

    expect(result).toHaveLength(2)
    expect(sendAlertMock).toHaveBeenCalledTimes(1)
    expect(sendAlertMock).toHaveBeenCalledWith(
      'platform.order_reconcile',
      expect.objectContaining({ discrepancy: 'paid_missing_grant', count: 2 }),
      expect.objectContaining({ dedupeKey: 'order_reconcile:paid_missing_grant' }),
    )
  })

  it('无差异 → 不推送', async () => {
    await runPlatformOrderReconcile()

    expect(sendAlertMock).not.toHaveBeenCalled()
  })
})
