// ---------------------------------------------------------------------------
// Actora Gateway — 套餐生效（单一入口）
// ---------------------------------------------------------------------------
// 套餐档位同时决定四件事：plan_id、日配额（quota_daily）、RPM、并发。
// 但 tenants 表里的 quota_daily / rate_limit_rpm / max_concurrent 是**生效值**
// （auth 中间件直接读 tenants，不读 plans），因此任何「换套餐」的入口都必须把
// plans 上的对应字段同步下来，否则会出现「已升级但限额没变」。
//
// 已有的换套餐入口（全部收敛到这里）：
//   · payments-bridge.bindTenantPlan —— 在线支付成功
//   · POST /api/v1/admin/plan-requests/:id/decide —— 链下开通审批通过
//   · PATCH /api/v1/admin/tenants/:id —— 后台手工改档
//   · PATCH /api/v1/admin/integrations/:id —— 合作方改档
// ---------------------------------------------------------------------------

import { getPool } from '../lib/db'

/** pg Pool / PoolClient 的最小公共接口，允许在事务里复用同一个 client。 */
export interface SqlExecutor {
  query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }>
}

export interface AppliedPlan {
  tenantId: string
  planSlug: string
  quotaDaily: string
  rateLimitRpm: number
  maxConcurrent: number
}

/**
 * 把套餐写到租户上（plan_id + 三项限额）。
 * @param resetQuota 开通新套餐时清空当日已用量（默认 false，避免后台改档误清账）。
 * @returns null = 租户或套餐不存在 / 套餐已停用。
 */
export async function applyPlanToTenant(
  tenantId: string,
  planId: string,
  opts: { resetQuota?: boolean; executor?: SqlExecutor } = {},
): Promise<AppliedPlan | null> {
  const exec = opts.executor ?? getPool()
  const { rows } = await exec.query(
    `UPDATE tenants t
        SET plan_id = p.id,
            quota_daily = p.quota_daily,
            rate_limit_rpm = p.rate_limit_rpm,
            max_concurrent = p.max_concurrent,
            quota_used = CASE WHEN $3::boolean THEN 0 ELSE t.quota_used END,
            updated_at = NOW()
       FROM plans p
      WHERE t.id = $1 AND p.id = $2 AND p.is_active = true
      RETURNING t.id AS tenant_id, p.slug AS plan_slug, p.quota_daily,
                p.rate_limit_rpm, p.max_concurrent`,
    [tenantId, planId, Boolean(opts.resetQuota)],
  )
  const row = rows[0]
  if (!row) return null
  return {
    tenantId: String(row.tenant_id),
    planSlug: String(row.plan_slug),
    quotaDaily: String(row.quota_daily),
    rateLimitRpm: Number(row.rate_limit_rpm),
    maxConcurrent: Number(row.max_concurrent),
  }
}

/** 按钱包地址解析租户 id（支付回调只带 subscriber 钱包）。 */
export async function findTenantIdByWallet(wallet: string, executor?: SqlExecutor): Promise<string | null> {
  const exec = executor ?? getPool()
  const { rows } = await exec.query(
    'SELECT id FROM tenants WHERE LOWER(wallet_address) = LOWER($1) LIMIT 1',
    [wallet],
  )
  return rows[0]?.id ? String(rows[0].id) : null
}
