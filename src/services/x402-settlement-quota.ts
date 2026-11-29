// ---------------------------------------------------------------------------
// Actora Gateway — x402 结算配额（每租户 / 每自然月）
// ---------------------------------------------------------------------------
// 平台只出 Keel 代播次数，开发者自带 payTo 直收。一次成功 settle 计 1 次：
//   · 发起 settle 前先预占（reservation），避免并发超卖；
//   · settle 成功 → commit（used + 1，写 x402_settlement_events）；
//   · settle 失败/超时 → release（预占行直接删除，不计数）；
//   · 预占 60s 过期，下一次预占时惰性清理。
//
// 没有套餐的租户按 Free 套餐计量（Free 每月 2 次），不再跳过配额检查：
// 否则旧租户/测试租户可以无限消耗平台代播次数。
//
// 套餐额度用尽后回落到包额度（P3）：`tenant_credits(kind='x402_settle')`。
// 包额度在**预占时即扣减**（reservation.kind='pack'），结算失败释放预占时退回；
// 因此月度 `reserved` 只统计 kind='included' 的预占，避免包额度被重复计入。
// ---------------------------------------------------------------------------

import { randomUUID } from 'node:crypto'
import { getPool } from '../lib/db'
import { consumeCreditsTx, grantCreditsTx } from './tenant-credits'

/** UTC 自然月起点（与 Keel 的月度口径一致）。 */
const PERIOD_SQL = `date_trunc('month', now() AT TIME ZONE 'UTC')::date`
const RESERVATION_TTL_SEC = 60

export type SettlementQuotaSource = 'plan' | 'override'

export interface SettlementQuotaInfo {
  tenantId: string
  /** 月度套餐额度（不含包额度）。 */
  included: number
  used: number
  reserved: number
  /** 剩余可用次数 = 月度余量 + 包额度余量。 */
  remaining: number
  /** 包额度余量（tenant_credits，kind='x402_settle'）。 */
  credits: number
  /** UTC 自然月起点（YYYY-MM-DD）。 */
  periodStart: string
  /** 额度来源：套餐默认 / 管理员单租户覆盖。 */
  source: SettlementQuotaSource
}

export interface SettlementCommitMeta {
  chain: string
  txHash: string
  payer: string
  payTo: string
  amountWei: string
}

interface QuotaRow {
  tenant_id: string
  included: string | null
  source: string | null
  period_start: string
  used: string
  reserved: string
  credits?: string
}

/**
 * 行 → 配额。`included` 为空只可能发生在 Free 套餐行也缺失的异常环境；
 * 正常路径下无套餐租户会回落到 Free（2 次/月）。此时返回 null 视为
 * 「无配额可校验」，由 gate 继续走 Keel（避免因配置缺失误伤调用）。
 */
function toQuotaInfo(row: QuotaRow | undefined): SettlementQuotaInfo | null {
  if (!row) return null
  const credits = Number(row.credits ?? 0)
  const hasIncluded = row.included !== null && row.included !== undefined
  // 无套餐行且无包额度 → null（视为无配额可校验）；仅有包额度时按 0 套餐计量。
  if (!hasIncluded && credits <= 0) return null
  const included = hasIncluded ? Number(row.included) : 0
  const used = Number(row.used)
  const reserved = Number(row.reserved)
  return {
    tenantId: String(row.tenant_id),
    included,
    used,
    reserved,
    remaining: Math.max(included - used - reserved, 0) + credits,
    credits,
    periodStart: String(row.period_start),
    source: row.source === 'override' ? 'override' : 'plan',
  }
}

/** 套餐额度 / 管理员 override / Free 兜底 / 本月用量 / 有效预占 的公共 SELECT 片段。 */
const QUOTA_COLUMNS = `
  COALESCE(t.x402_settlements_override, p.x402_settlements_monthly,
           fp.x402_settlements_monthly)::text AS included,
  CASE WHEN t.x402_settlements_override IS NOT NULL THEN 'override' ELSE 'plan' END AS source,
  ${PERIOD_SQL}::text AS period_start,
  COALESCE(u.used, 0)::text AS used,
  (SELECT count(*) FROM x402_settlement_reservations r
    WHERE r.tenant_id = t.id
      AND r.period_start = ${PERIOD_SQL}
      AND r.kind = 'included'
      AND r.expires_at > now())::text AS reserved,
  (SELECT COALESCE(SUM(c.remaining), 0) FROM tenant_credits c
    WHERE c.tenant_id = t.id
      AND c.kind = 'x402_settle'
      AND c.remaining > 0
      AND (c.expires_at IS NULL OR c.expires_at > NOW()))::text AS credits`

/**
 * 按 Agent 找到 owner 租户与套餐额度。
 * @returns null 表示该 Agent 没有有效额度（内部/测试），不做配额限制。
 */
export async function loadSettlementQuota(
  agentId: number,
  chain: string,
): Promise<SettlementQuotaInfo | null> {
  const { rows } = await getPool().query(
    `SELECT t.id::text AS tenant_id, ${QUOTA_COLUMNS}
       FROM agents a
       JOIN tenants t ON lower(t.wallet_address) = lower(a.owner) AND t.status = 'active'
       LEFT JOIN plans p ON p.id = t.plan_id
       LEFT JOIN plans fp ON fp.slug = 'free'
       LEFT JOIN x402_settlement_usage u
         ON u.tenant_id = t.id AND u.period_start = ${PERIOD_SQL}
      WHERE a.id = $1 AND lower(a.chain) = lower($2)
      LIMIT 1`,
    [agentId, chain],
  )
  return toQuotaInfo(rows[0] as QuotaRow | undefined)
}

/** 按租户读取本月额度（面板展示用，与 gate 口径一致）。 */
export async function getTenantSettlementQuota(
  tenantId: string,
): Promise<SettlementQuotaInfo | null> {
  const { rows } = await getPool().query(
    `SELECT t.id::text AS tenant_id, ${QUOTA_COLUMNS}
       FROM tenants t
       LEFT JOIN plans p ON p.id = t.plan_id
       LEFT JOIN plans fp ON fp.slug = 'free'
       LEFT JOIN x402_settlement_usage u
         ON u.tenant_id = t.id AND u.period_start = ${PERIOD_SQL}
      WHERE t.id = $1 AND t.status = 'active'
      LIMIT 1`,
    [tenantId],
  )
  return toQuotaInfo(rows[0] as QuotaRow | undefined)
}

/**
 * 惰性回收过期预占：删除 + 退回包额度（`kind='pack'` 在预占时已扣减）。
 * 单条 CTE 语句保证「删除」与「退款」原子完成，避免并发重复退款。
 */
async function refundExpiredReservations(tenantId: string): Promise<void> {
  await getPool().query(
    `WITH expired AS (
       DELETE FROM x402_settlement_reservations
        WHERE tenant_id = $1 AND period_start = ${PERIOD_SQL} AND expires_at < now()
        RETURNING tenant_id, kind
     ), refund AS (
       SELECT tenant_id, count(*)::bigint AS units
         FROM expired
        WHERE kind = 'pack'
        GROUP BY tenant_id
     )
     INSERT INTO tenant_credits (tenant_id, kind, units, remaining, source)
     SELECT tenant_id, 'x402_settle', units, units, 'refund' FROM refund`,
    [tenantId],
  )
}

/**
 * 原子预占 1 次结算。返回 reservation id；额度不足返回 null。
 *
 * 先扣当月套餐额度；套餐余量为 0 时回落到包额度（预占行 kind='pack'，
 * 额度在本次事务内即扣减，commit 不重复扣、release 退回）。
 */
export async function reserveSettlement(
  quota: SettlementQuotaInfo,
  agentId: number,
): Promise<string | null> {
  await refundExpiredReservations(quota.tenantId)

  const client = await getPool().connect()
  try {
    await client.query('BEGIN')

    await client.query(
      `INSERT INTO x402_settlement_usage (tenant_id, period_start, included, used)
       VALUES ($1, ${PERIOD_SQL}, $2, 0)
       ON CONFLICT (tenant_id, period_start)
       DO UPDATE SET included = EXCLUDED.included, updated_at = NOW()`,
      [quota.tenantId, quota.included],
    )

    // 锁住本月用量行，串行化同一租户的并发预占
    const { rows } = await client.query(
      `SELECT included::text, used::text,
              (SELECT count(*) FROM x402_settlement_reservations
                WHERE tenant_id = $1
                  AND period_start = ${PERIOD_SQL}
                  AND kind = 'included'
                  AND expires_at > now())::text AS reserved
         FROM x402_settlement_usage
        WHERE tenant_id = $1 AND period_start = ${PERIOD_SQL}
        FOR UPDATE`,
      [quota.tenantId],
    )
    const row = rows[0]
    if (!row) {
      await client.query('ROLLBACK')
      return null
    }
    const remaining = Number(row.included) - Number(row.used) - Number(row.reserved)

    // 套餐额度用尽 → 回落到包额度（同一事务内扣减，失败整体回滚）
    let kind: 'included' | 'pack' = 'included'
    if (remaining <= 0) {
      const consumed = await consumeCreditsTx(client, quota.tenantId, 'x402_settle', 1)
      if (!consumed) {
        await client.query('ROLLBACK')
        return null
      }
      kind = 'pack'
    }

    const id = randomUUID()
    await client.query(
      `INSERT INTO x402_settlement_reservations (id, tenant_id, period_start, agent_id, expires_at, kind)
       VALUES ($1, $2, ${PERIOD_SQL}, $3, now() + ($4 || ' seconds')::interval, $5)`,
      [id, quota.tenantId, agentId, String(RESERVATION_TTL_SEC), kind],
    )
    await client.query('COMMIT')
    return id
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {})
    throw err
  } finally {
    client.release()
  }
}

/**
 * 结算成功：删除预占、扣减 1 次、写对账事件。
 * 预占已不存在时（重复提交/过期）静默返回。
 * `kind='pack'` 的额度已在预占时扣减，这里只写事件、不再计次。
 */
export async function commitSettlement(
  reservationId: string,
  meta: SettlementCommitMeta,
): Promise<void> {
  const client = await getPool().connect()
  try {
    await client.query('BEGIN')
    const { rows } = await client.query(
      `DELETE FROM x402_settlement_reservations
        WHERE id = $1
        RETURNING tenant_id::text, period_start::text, agent_id, kind`,
      [reservationId],
    )
    const reservation = rows[0]
    if (reservation) {
      if (reservation.kind !== 'pack') {
        await client.query(
          `UPDATE x402_settlement_usage
              SET used = used + 1, updated_at = NOW()
            WHERE tenant_id = $1 AND period_start = $2`,
          [reservation.tenant_id, reservation.period_start],
        )
      }
      await client.query(
        `INSERT INTO x402_settlement_events
           (tenant_id, agent_id, chain, tx_hash, payer, pay_to, amount_wei)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (tx_hash) DO NOTHING`,
        [
          reservation.tenant_id,
          reservation.agent_id,
          meta.chain,
          meta.txHash,
          meta.payer,
          meta.payTo,
          meta.amountWei,
        ],
      )
    }
    await client.query('COMMIT')
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {})
    throw err
  } finally {
    client.release()
  }
}

/** 结算失败/超时：释放预占，不计数；包额度预占同时退回。 */
export async function releaseSettlement(reservationId: string): Promise<void> {
  const client = await getPool().connect()
  try {
    await client.query('BEGIN')
    const { rows } = await client.query(
      `DELETE FROM x402_settlement_reservations
        WHERE id = $1
        RETURNING tenant_id::text, kind`,
      [reservationId],
    )
    const reservation = rows[0]
    if (reservation?.kind === 'pack') {
      await grantCreditsTx(client, {
        tenantId: reservation.tenant_id,
        kind: 'x402_settle',
        units: 1,
        source: 'refund',
      })
    }
    await client.query('COMMIT')
  } catch (err) {
    try {
      await client.query('ROLLBACK')
    } catch {
      // 连接已失效时忽略回滚错误，保留原始异常
    }
    throw err
  } finally {
    client.release()
  }
}
