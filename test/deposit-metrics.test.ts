// ---------------------------------------------------------------------------
// Actora Gateway — 订单专属地址可观测指标单测（D10）
// 覆盖：未扫过 / 扫链滞后 / unmatched 时长与错链告警 / 建址失败窗口 /
//       归集金额与未归集时长告警 / DB 异常降级。
// ---------------------------------------------------------------------------
import { describe, it, expect, vi, beforeEach } from 'vitest'

const queryMock = vi.hoisted(() => vi.fn())

vi.mock('../src/lib/db', () => ({ getPool: () => ({ query: queryMock }) }))

import {
  getDepositMetrics,
  noteScanSuccess,
  noteWalletCreateFailure,
  resetDepositMetrics,
} from '../src/services/deposit-metrics'

const NOW = new Date('2026-11-13T10:00:00Z')

beforeEach(() => {
  vi.clearAllMocks()
  resetDepositMetrics()
  queryMock.mockResolvedValue({ rows: [] })
})

describe('getDepositMetrics', () => {
  it('未扫过且无异常 → 全空、无告警', async () => {
    const metrics = await getDepositMetrics(NOW)

    expect(metrics).toMatchObject({
      chains: {},
      scanLagSeconds: null,
      unmatchedOpenTotal: 0,
      walletCreateFailures5m: 0,
      sweepPendingUsd: 0,
      paidNotSweptHours: 0,
      alerts: [],
    })
  })

  it('扫链滞后超过 120s → 告警', async () => {
    noteScanSuccess(['bsc'], new Date(NOW.getTime() - 300_000))

    const metrics = await getDepositMetrics(NOW)

    expect(metrics.chains).toEqual({ bsc: 300 })
    expect(metrics.scanLagSeconds).toBe(300)
    expect(metrics.alerts.some((a) => a.startsWith('deposit_scan_lag_seconds'))).toBe(true)
  })

  it('unmatched 持续超过 1h + 错链入账 → 两类告警', async () => {
    queryMock.mockResolvedValue({
      rows: [
        { reason: 'wrong_chain', n: 1, oldest: new Date(NOW.getTime() - 2 * 3600_000) },
        { reason: 'late', n: 2, oldest: new Date(NOW.getTime() - 30 * 60_000) },
      ],
    })

    const metrics = await getDepositMetrics(NOW)

    expect(metrics.unmatchedOpen).toEqual({ wrong_chain: 1, late: 2 })
    expect(metrics.unmatchedOpenTotal).toBe(3)
    expect(metrics.alerts).toEqual([
      'deposit_unmatched_open=3 older than 1h',
      'deposit_wrong_chain=1',
    ])
  })

  it('unmatched 存在但未满 1h → 不触发持续告警', async () => {
    queryMock.mockResolvedValue({
      rows: [{ reason: 'underpaid', n: 1, oldest: new Date(NOW.getTime() - 10 * 60_000) }],
    })

    const metrics = await getDepositMetrics(NOW)

    expect(metrics.alerts).toEqual([])
  })

  it('5 分钟内建址失败超过 3 次 → 告警；窗口外自动剔除', async () => {
    for (let i = 0; i < 4; i += 1) noteWalletCreateFailure(NOW.getTime() - i * 1000)
    noteWalletCreateFailure(NOW.getTime() - 10 * 60_000)

    const metrics = await getDepositMetrics(NOW)

    expect(metrics.walletCreateFailures5m).toBe(4)
    expect(metrics.alerts).toEqual(['keel_wallet_create_fail=4 in 5m'])
  })

  it('已收未归集 > $500 且超 24h → 两类告警', async () => {
    queryMock.mockImplementation(async (sql: string) => {
      if (String(sql).includes('unmatched_deposits')) return { rows: [] }
      return {
        rows: [
          {
            intent_id: 'pack-1',
            expected_units: '100000000',
            swept_units: '0',
            price_usd_cents: '60000',
            paid_at: new Date(NOW.getTime() - 30 * 3_600_000),
          },
        ],
      }
    })

    const metrics = await getDepositMetrics(NOW)

    expect(metrics.sweepPendingUsd).toBe(600)
    expect(metrics.paidNotSweptHours).toBe(30)
    expect(metrics.alerts).toEqual([
      'deposit_sweep_pending_usd=600 > 500',
      'paid_not_swept_hours=30 > 24',
    ])
  })

  it('部分归集按比例折算金额；已归集完成不计入时长', async () => {
    queryMock.mockImplementation(async (sql: string) => {
      if (String(sql).includes('unmatched_deposits')) return { rows: [] }
      return {
        rows: [
          {
            intent_id: 'plan-1',
            expected_units: '100',
            swept_units: '50',
            price_usd_cents: '1000',
            paid_at: new Date(NOW.getTime() - 5 * 3_600_000),
          },
          {
            intent_id: 'plan-2',
            expected_units: '200',
            swept_units: '200',
            price_usd_cents: '5000',
            paid_at: new Date(NOW.getTime() - 60 * 3_600_000),
          },
        ],
      }
    })

    const metrics = await getDepositMetrics(NOW)

    expect(metrics.sweepPendingUsd).toBe(5)
    expect(metrics.paidNotSweptHours).toBe(5)
    expect(metrics.alerts).toEqual([])
  })

  it('DB 异常时降级为进程内指标，不抛错', async () => {
    queryMock.mockRejectedValue(new Error('db down'))
    noteScanSuccess(['bsc'], NOW)

    const metrics = await getDepositMetrics(NOW)

    expect(metrics.unmatchedOpen).toEqual({})
    expect(metrics.scanLagSeconds).toBe(0)
    expect(metrics.sweepPendingUsd).toBeNull()
    expect(metrics.paidNotSweptHours).toBeNull()
  })
})
