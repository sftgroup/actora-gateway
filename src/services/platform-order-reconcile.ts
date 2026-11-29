// ---------------------------------------------------------------------------
// Actora Gateway — 平台订单对账（P9）
// ---------------------------------------------------------------------------
// 买包 / 套餐订单的「付款 → 授予」在同一事务内完成；本任务定期检查四类
// 结构性异常并送统一告警通道：
//   · paid_missing_grant   ：paid 但 granted_at 为空（授予事务未落完成）
//   · pack_credit_missing  ：pack 订单已授予，但 tenant_credits 没有对应行
//   · pack_credit_mismatch ：tenant_credits.units 与订单 metadata.units 不一致
//   · pack_credit_orphan   ：tenant_credits 指向不存在 / 未支付的订单
//
// 只在主实例跑；去重窗口默认 6 小时，避免未处理异常每小时刷屏。
// 不做自动补偿：资金相关差异一律先告警人工核查。
// ---------------------------------------------------------------------------

import { config } from '../config'
import { getPool } from '../lib/db'
import { isPrimaryInstance } from '../lib/instance'
import { sendAlert } from './alert-channel'

export type PlatformOrderDiscrepancyType =
  | 'paid_missing_grant'
  | 'pack_credit_missing'
  | 'pack_credit_mismatch'
  | 'pack_credit_orphan'

export interface PlatformOrderDiscrepancy {
  type: PlatformOrderDiscrepancyType
  intentId: string
  tenantId: string | null
  detail: string
}

/** pg Pool / PoolClient 的最小公共接口，便于单测注入。 */
export interface ReconcileExecutor {
  query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }>
}

const MAX_ROWS_PER_CHECK = 200

/** 只读检查，返回所有差异（不改库）。 */
export async function findPlatformOrderDiscrepancies(
  executor: ReconcileExecutor,
  graceMinutes = 10,
): Promise<PlatformOrderDiscrepancy[]> {
  const out: PlatformOrderDiscrepancy[] = []
  const grace = Math.max(0, Math.trunc(graceMinutes))

  const missingGrant = await executor.query(
    `SELECT intent_id, tenant_id::text AS tenant_id, purpose, paid_at
       FROM payment_intents
      WHERE status = 'paid'
        AND purpose IN ('pack', 'plan')
        AND granted_at IS NULL
        AND paid_at < NOW() - make_interval(mins => $1)
      ORDER BY paid_at
      LIMIT $2`,
    [grace, MAX_ROWS_PER_CHECK],
  )
  for (const row of missingGrant.rows) {
    out.push({
      type: 'paid_missing_grant',
      intentId: String(row.intent_id),
      tenantId: row.tenant_id ? String(row.tenant_id) : null,
      detail: `${String(row.purpose)} paid at ${new Date(row.paid_at).toISOString()} without grant`,
    })
  }

  const creditMissing = await executor.query(
    `SELECT pi.intent_id, pi.tenant_id::text AS tenant_id, pi.metadata->>'units' AS units
       FROM payment_intents pi
       LEFT JOIN tenant_credits tc ON tc.intent_id = pi.intent_id
      WHERE pi.status = 'paid'
        AND pi.purpose = 'pack'
        AND pi.granted_at IS NOT NULL
        AND tc.id IS NULL
      ORDER BY pi.paid_at
      LIMIT $1`,
    [MAX_ROWS_PER_CHECK],
  )
  for (const row of creditMissing.rows) {
    out.push({
      type: 'pack_credit_missing',
      intentId: String(row.intent_id),
      tenantId: row.tenant_id ? String(row.tenant_id) : null,
      detail: `expected ${String(row.units ?? '0')} credits, none found`,
    })
  }

  const creditMismatch = await executor.query(
    `SELECT pi.intent_id, pi.tenant_id::text AS tenant_id,
            tc.units::text AS granted_units, pi.metadata->>'units' AS expected_units
       FROM payment_intents pi
       JOIN tenant_credits tc ON tc.intent_id = pi.intent_id
      WHERE pi.status = 'paid'
        AND pi.purpose = 'pack'
        AND tc.units::text <> COALESCE(pi.metadata->>'units', '')
      ORDER BY pi.paid_at
      LIMIT $1`,
    [MAX_ROWS_PER_CHECK],
  )
  for (const row of creditMismatch.rows) {
    out.push({
      type: 'pack_credit_mismatch',
      intentId: String(row.intent_id),
      tenantId: row.tenant_id ? String(row.tenant_id) : null,
      detail: `granted ${String(row.granted_units)}, expected ${String(row.expected_units ?? '0')}`,
    })
  }

  const orphanCredits = await executor.query(
    `SELECT tc.intent_id, tc.tenant_id::text AS tenant_id, tc.units::text AS units,
            pi.status AS order_status
       FROM tenant_credits tc
       LEFT JOIN payment_intents pi ON pi.intent_id = tc.intent_id
      WHERE tc.source = 'pack'
        AND tc.intent_id IS NOT NULL
        AND (pi.intent_id IS NULL OR pi.status <> 'paid')
      ORDER BY tc.id
      LIMIT $1`,
    [MAX_ROWS_PER_CHECK],
  )
  for (const row of orphanCredits.rows) {
    out.push({
      type: 'pack_credit_orphan',
      intentId: String(row.intent_id),
      tenantId: row.tenant_id ? String(row.tenant_id) : null,
      detail: `credit row (${String(row.units)} units) has order status=${String(row.order_status ?? 'missing')}`,
    })
  }

  return out
}

let timer: ReturnType<typeof setInterval> | null = null

/** 跑一轮对账；按差异类型聚合后送告警。 */
export async function runPlatformOrderReconcile(): Promise<PlatformOrderDiscrepancy[]> {
  const discrepancies = await findPlatformOrderDiscrepancies(
    getPool(),
    config.orderReconcileGraceMinutes,
  )
  if (discrepancies.length === 0) return discrepancies

  const grouped = new Map<PlatformOrderDiscrepancyType, PlatformOrderDiscrepancy[]>()
  for (const item of discrepancies) {
    const list = grouped.get(item.type) ?? []
    list.push(item)
    grouped.set(item.type, list)
  }

  for (const [type, list] of grouped) {
    console.warn(`[order-reconcile] ${type}: ${list.length} discrepancy(ies)`)
    await sendAlert(
      'platform.order_reconcile',
      {
        discrepancy: type,
        count: list.length,
        sample: list.slice(0, 5).map((item) => ({
          intentId: item.intentId,
          tenantId: item.tenantId,
          detail: item.detail,
        })),
      },
      { dedupeKey: `order_reconcile:${type}`, dedupeMs: config.orderReconcileDedupeMs },
    )
  }
  return discrepancies
}

/** 启动对账；非主实例 / 间隔 <= 0 时跳过。 */
export function startPlatformOrderReconcile(): ReturnType<typeof setInterval> | null {
  if (!isPrimaryInstance()) {
    console.log('[order-reconcile] skipped on this worker')
    return null
  }
  const interval = config.orderReconcileIntervalMs
  if (!Number.isFinite(interval) || interval <= 0) {
    console.log('[order-reconcile] disabled (ORDER_RECONCILE_INTERVAL_MS <= 0)')
    return null
  }
  if (timer) return timer

  void runPlatformOrderReconcile().catch((err) => {
    console.error(`[order-reconcile] failed: ${(err as Error).message}`)
  })
  timer = setInterval(() => {
    void runPlatformOrderReconcile().catch((err) => {
      console.error(`[order-reconcile] failed: ${(err as Error).message}`)
    })
  }, interval)
  timer.unref?.()
  console.log(`[order-reconcile] started (interval=${interval}ms)`)
  return timer
}

export function stopPlatformOrderReconcile(): void {
  if (timer) clearInterval(timer)
  timer = null
}
