// ---------------------------------------------------------------------------
// Actora Gateway — 未匹配入账人工处理（D6）
// ---------------------------------------------------------------------------
// 扫链判定为 late / underpaid / wrong_chain / wrong_asset / duplicate 的流水
// 落 `unmatched_deposits` 后由后台认领：
//   · credit  — 人工决定补授权益（套餐 / 额度包），审计留在该行；
//   · dismiss — 判定无需处理（金额过小 / 客户另行沟通等）。
//
// 「认领后权益正确、可追溯」：
//   · 套餐走 `applyPlanToTenant`（与自动核销同一入口）；
//   · 额度包走 `grantCreditsTx`（`intent_id` 唯一，重复认领不会重复发放）；
//   · 同一订单已有 credited 记录时拒绝再次认领（幂等 + 防重复发放）。
// ---------------------------------------------------------------------------

import { getPool } from '../lib/db'
import { PlatformOrderError } from './platform-orders'
import { applyPlanToTenantRecord } from '../platform/services/tenant-store'
import { grantCreditsTx, type CreditKind } from './tenant-credits'

export type UnmatchedStatus = 'open' | 'credited' | 'swept' | 'dismissed'

export interface UnmatchedDepositListFilters {
  status?: UnmatchedStatus
  reason?: string
  limit?: number
}

export interface UnmatchedDepositView {
  id: string
  chain: string
  txHash: string
  logIndex: number
  fromAddress: string | null
  toAddress: string
  assetSymbol: string
  units: string
  intentId: string | null
  reason: string
  status: UnmatchedStatus
  note: string | null
  resolvedAt: string | null
  resolvedBy: string | null
  createdAt: string
}

const COLUMNS = `id::text, chain, tx_hash, log_index, from_address, to_address, asset_symbol,
  units::text, intent_id, reason, status, note, resolved_at, resolved_by, created_at`

function toView(row: Record<string, unknown>): UnmatchedDepositView {
  return {
    id: String(row.id),
    chain: String(row.chain),
    txHash: String(row.tx_hash),
    logIndex: Number(row.log_index),
    fromAddress: row.from_address ? String(row.from_address) : null,
    toAddress: String(row.to_address),
    assetSymbol: String(row.asset_symbol),
    units: String(row.units),
    intentId: row.intent_id ? String(row.intent_id) : null,
    reason: String(row.reason),
    status: row.status as UnmatchedStatus,
    note: row.note ? String(row.note) : null,
    resolvedAt: row.resolved_at ? new Date(row.resolved_at as string).toISOString() : null,
    resolvedBy: row.resolved_by ? String(row.resolved_by) : null,
    createdAt: new Date(row.created_at as string).toISOString(),
  }
}

/** 列异常入账；默认只看 open。 */
export async function listUnmatchedDeposits(
  filters: UnmatchedDepositListFilters = {},
): Promise<UnmatchedDepositView[]> {
  const status = filters.status ?? 'open'
  const limit = Math.min(Math.max(filters.limit ?? 50, 1), 200)
  const params: unknown[] = [status, limit]
  let where = `status = $1`
  if (filters.reason) {
    params.push(filters.reason)
    where += ` AND reason = $3`
  }
  const { rows } = await getPool().query(
    `SELECT ${COLUMNS}
       FROM unmatched_deposits
      WHERE ${where}
      ORDER BY created_at DESC
      LIMIT $2`,
    params,
  )
  return rows.map(toView)
}

interface LockedRow {
  id: string
  status: string
  intent_id: string | null
  note: string | null
  tenant_id: string | null
  purpose: string | null
  order_status: string | null
  metadata: Record<string, unknown> | null
}

/**
 * 认领入账：事务内锁定该行 → 校验订单可授权益 → 授权益 → 标记 credited。
 * 任一步失败整体回滚，行保持 open 以便重试。
 */
export async function creditUnmatchedDeposit(params: {
  id: string
  note?: string
  resolvedBy?: string
}): Promise<UnmatchedDepositView> {
  const client = await getPool().connect()
  try {
    await client.query('BEGIN')
    const { rows } = await client.query(
      `SELECT u.id::text, u.status, u.intent_id, u.note,
              p.tenant_id::text AS tenant_id, p.purpose, p.status AS order_status, p.metadata
         FROM unmatched_deposits u
         LEFT JOIN payment_intents p ON p.intent_id = u.intent_id
        WHERE u.id = $1
        FOR UPDATE OF u`,
      [params.id],
    )
    const row = rows[0] as LockedRow | undefined
    if (!row) throw new PlatformOrderError(404, 'unmatched deposit not found')
    if (row.status !== 'open') {
      throw new PlatformOrderError(409, `unmatched deposit is already ${row.status}`)
    }
    if (!row.intent_id || !row.tenant_id) {
      throw new PlatformOrderError(409, 'deposit has no order to credit; dismiss instead')
    }
    if (row.order_status === 'paid') {
      throw new PlatformOrderError(409, 'order is already settled; dismiss instead')
    }

    const dup = await client.query(
      `SELECT 1 FROM unmatched_deposits
        WHERE intent_id = $1 AND status = 'credited' AND id <> $2
        LIMIT 1`,
      [row.intent_id, params.id],
    )
    if (dup.rows.length > 0) {
      throw new PlatformOrderError(409, 'another deposit for this order was already credited')
    }

    const metadata = row.metadata ?? {}
    if (row.purpose === 'plan') {
      const planId = String(metadata.planId ?? '')
      const applied = planId
        ? await applyPlanToTenantRecord(row.tenant_id, planId, { resetQuota: true, executor: client })
        : null
      if (!applied) {
        throw new PlatformOrderError(409, 'plan not found or inactive; cannot credit')
      }
    } else {
      const kind: CreditKind = metadata.kind === 'tokens' ? 'tokens' : 'x402_settle'
      await grantCreditsTx(client, {
        tenantId: row.tenant_id,
        kind,
        units: Number(String(metadata.units ?? '0')),
        source: 'pack',
        intentId: row.intent_id,
      })
    }

    const updated = await client.query(
      `UPDATE unmatched_deposits
          SET status = 'credited',
              note = COALESCE($2, note),
              resolved_at = NOW(),
              resolved_by = $3
        WHERE id = $1 AND status = 'open'
        RETURNING ${COLUMNS}`,
      [params.id, params.note ?? null, params.resolvedBy ?? 'admin'],
    )
    if (!updated.rows[0]) throw new PlatformOrderError(409, 'unmatched deposit is no longer open')
    await client.query('COMMIT')
    return toView(updated.rows[0])
  } catch (err) {
    try {
      await client.query('ROLLBACK')
    } catch {
      // 连接失效时忽略回滚错误，保留原始异常
    }
    throw err
  } finally {
    client.release()
  }
}

/** 标记无需处理（不授权益）。 */
export async function dismissUnmatchedDeposit(params: {
  id: string
  note?: string
  resolvedBy?: string
}): Promise<UnmatchedDepositView> {
  const { rows } = await getPool().query(
    `UPDATE unmatched_deposits
        SET status = 'dismissed',
            note = COALESCE($2, note),
            resolved_at = NOW(),
            resolved_by = $3
      WHERE id = $1 AND status = 'open'
      RETURNING ${COLUMNS}`,
    [params.id, params.note ?? null, params.resolvedBy ?? 'admin'],
  )
  const row = rows[0]
  if (!row) {
    const exists = await getPool().query(`SELECT status FROM unmatched_deposits WHERE id = $1`, [params.id])
    if (!exists.rows[0]) throw new PlatformOrderError(404, 'unmatched deposit not found')
    throw new PlatformOrderError(409, `unmatched deposit is already ${exists.rows[0].status}`)
  }
  return toView(row)
}
