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
//
// 实际写表收敛在 platform/services/tenant-store.ts（tenants 唯一写入口）。
// ---------------------------------------------------------------------------

import { getPool } from '../lib/db'
import {
  applyPlanToTenantRecord,
  type AppliedPlan,
  type SqlExecutor,
} from '../platform/services/tenant-store'

export type { AppliedPlan, SqlExecutor }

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
  return applyPlanToTenantRecord(tenantId, planId, opts)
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
