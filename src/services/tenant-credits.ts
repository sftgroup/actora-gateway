// ---------------------------------------------------------------------------
// Actora Gateway — 不过期额度账本（P2）
// ---------------------------------------------------------------------------
// `tenant_credits` 记包额度（结算次数 / token），与月度套餐额度分账。
// 调用方约定：先消耗当月套餐额度，再用本账本（本模块只负责包额度）。
// 授予以 `intent_id` 幂等；消耗为全有或全无，按「先到期先消耗」跨行扣减。
// ---------------------------------------------------------------------------

import { getPool } from '../lib/db'

export type CreditKind = 'tokens' | 'x402_settle'

export interface GrantCreditsParams {
  tenantId: string
  kind: CreditKind
  units: number
  source?: string
  /** 平台订单 id；同一订单重复授予会被忽略（幂等）。 */
  intentId?: string | null
  /** null / 省略 = 不过期。 */
  expiresAt?: Date | null
}

/** pg Pool / PoolClient 的最小公共接口，允许在事务里复用同一个 client。 */
export interface CreditExecutor {
  query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }>
}

function assertUnits(units: number): void {
  if (!Number.isSafeInteger(units) || units <= 0) {
    throw new Error(`credits: units must be a positive safe integer, got ${units}`)
  }
}

/** 在同一事务内授予（调用方负责 BEGIN / COMMIT / ROLLBACK）。 */
export async function grantCreditsTx(
  executor: CreditExecutor,
  params: GrantCreditsParams,
): Promise<boolean> {
  const { tenantId, kind, units, source = 'pack', intentId = null, expiresAt = null } = params
  assertUnits(units)

  const { rows } = await executor.query(
    `INSERT INTO tenant_credits (tenant_id, kind, units, remaining, source, intent_id, expires_at)
     VALUES ($1, $2, $3::bigint, $3::bigint, $4, $5, $6)
     ON CONFLICT (intent_id) DO NOTHING
     RETURNING id`,
    [tenantId, kind, String(units), source, intentId, expiresAt],
  )
  return rows.length > 0
}

/** 授予额度；同一 intentId 重复调用返回 false（已授予过）。 */
export async function grantCredits(params: GrantCreditsParams): Promise<boolean> {
  return grantCreditsTx(getPool(), params)
}

/** 可用余额（只计未过期且 remaining > 0 的行）。 */
export async function getCreditBalance(tenantId: string, kind: CreditKind): Promise<bigint> {
  const { rows } = await getPool().query(
    `SELECT COALESCE(SUM(remaining), 0)::text AS total
       FROM tenant_credits
      WHERE tenant_id = $1
        AND kind = $2
        AND remaining > 0
        AND (expires_at IS NULL OR expires_at > NOW())`,
    [tenantId, kind],
  )
  return BigInt(String(rows[0]?.total ?? '0'))
}

/**
 * 在同一事务内扣减（调用方负责 BEGIN / COMMIT / ROLLBACK）。
 * 余额不足时不做任何扣减并返回 false；足够时跨行扣减（先到期先消耗，NULL 最后）。
 */
export async function consumeCreditsTx(
  executor: CreditExecutor,
  tenantId: string,
  kind: CreditKind,
  units: number,
): Promise<boolean> {
  assertUnits(units)

  const { rows } = await executor.query(
    `SELECT id, remaining::text AS remaining
       FROM tenant_credits
      WHERE tenant_id = $1
        AND kind = $2
        AND remaining > 0
        AND (expires_at IS NULL OR expires_at > NOW())
      ORDER BY expires_at NULLS LAST, id
      FOR UPDATE`,
    [tenantId, kind],
  )

  const available = rows.reduce((sum, row) => sum + BigInt(String(row.remaining)), 0n)
  let needed = BigInt(units)
  if (available < needed) return false

  for (const row of rows) {
    if (needed === 0n) break
    const remaining = BigInt(String(row.remaining))
    const take = remaining < needed ? remaining : needed
    await executor.query(
      `UPDATE tenant_credits SET remaining = remaining - $2::bigint WHERE id = $1`,
      [row.id, take.toString()],
    )
    needed -= take
  }
  return true
}

/** 消耗额度（自带事务）。余额不足时不扣减并返回 false。 */
export async function consumeCredits(
  tenantId: string,
  kind: CreditKind,
  units: number,
): Promise<boolean> {
  assertUnits(units)

  const client = await getPool().connect()
  try {
    await client.query('BEGIN')
    const consumed = await consumeCreditsTx(client, tenantId, kind, units)
    await client.query(consumed ? 'COMMIT' : 'ROLLBACK')
    return consumed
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
