// ---------------------------------------------------------------------------
// Actora Gateway — tenants 表唯一写入入口
// ---------------------------------------------------------------------------
// 所有权：平台基础与 SRE 组（G1）。
// 约束：除本模块外，全仓禁止 INSERT INTO tenants / UPDATE tenants。
// 读查询仍可留在各业务模块（跨域读取应走 shared/contracts 的 TenantReadPort）。
// ---------------------------------------------------------------------------

import { getPool } from '../../lib/db'

/** pg Pool / PoolClient 的最小公共接口，允许在事务里复用同一个 client。 */
export interface SqlExecutor {
  query: (sql: string, params?: unknown[]) => Promise<{ rows: any[]; rowCount?: number | null }>
}

// ── API Key ───────────────────────────────────────────────────────────────

/** 写入新的 api_key 摘要并清掉历史明文（auth 回填 / 用户轮换）。 */
export async function setTenantApiKeyHash(
  tenantId: string,
  apiKeyHash: string,
  opts: { touch?: boolean } = {}
): Promise<{ id: string } | null> {
  const { rows } = await getPool().query(
    `UPDATE tenants SET api_key_hash = $1, api_key = NULL${opts.touch ? ', updated_at = NOW()' : ''}
      WHERE id = $2 RETURNING id`,
    [apiKeyHash, tenantId]
  )
  return rows[0] ?? null
}

/** 轮换合作方租户的明文 api_key（同时清掉旧的摘要）。 */
export async function rotateTenantPlaintextApiKey(
  tenantId: string,
  apiKey: string
): Promise<void> {
  await getPool().query(
    `UPDATE tenants SET api_key = $1, api_key_hash = NULL, updated_at = NOW() WHERE id = $2`,
    [apiKey, tenantId]
  )
}

// ── 创建 ──────────────────────────────────────────────────────────────────

/** 钱包登录：kind=partner，继承 Free 档限额。 */
export async function createPartnerTenantWithApiKey(
  walletAddress: string,
  planId: string | null,
  quotaDaily: number,
  apiKeyHash: string
): Promise<{ id: string }> {
  const { rows } = await getPool().query(
    `INSERT INTO tenants (wallet_address, kind, plan_id, quota_daily, rate_limit_rpm, max_concurrent, api_key_hash)
     VALUES ($1, 'partner', $2, $3, 5, 1, $4)
     RETURNING id`,
    [walletAddress, planId, quotaDaily, apiKeyHash]
  )
  return rows[0]
}

/** 钱包登录：kind=user，继承 Free 档限额。 */
export async function createUserTenantWithApiKey(
  walletAddress: string,
  planId: string | null,
  quotaDaily: number,
  apiKeyHash: string
): Promise<{ id: string }> {
  const { rows } = await getPool().query(
    `INSERT INTO tenants (wallet_address, kind, plan_id, quota_daily, rate_limit_rpm, max_concurrent, api_key_hash)
     VALUES ($1, 'user', $2, $4, 5, 1, $3)
     RETURNING id`,
    [walletAddress, planId, apiKeyHash, quotaDaily]
  )
  return rows[0]
}

/** 后台创建 / 复用合作方租户（明文 api_key，同 004 迁移口径）。 */
export async function upsertPartnerTenant(
  input: {
    walletAddress: string
    name: string
    planId: string
    quotaDaily: number | string
    apiKey: string
  },
  executor?: SqlExecutor
): Promise<{ id: string }> {
  const exec = executor ?? getPool()
  const { rows } = await exec.query(
    `INSERT INTO tenants (wallet_address, name, plan_id, quota_daily, rate_limit_rpm, max_concurrent, api_key, kind)
     VALUES ($1, $2, $3, $4, 100, 10, $5, 'partner')
     ON CONFLICT (wallet_address) DO UPDATE
       SET plan_id = EXCLUDED.plan_id, api_key = EXCLUDED.api_key, api_key_hash = NULL,
           kind = 'partner', updated_at = NOW()
     RETURNING id`,
    [input.walletAddress, input.name, input.planId, input.quotaDaily, input.apiKey]
  )
  return rows[0]
}

/** 无钱包（邮箱）身份：按 wallet_address 幂等创建。 */
export async function upsertWalletlessTenant(
  walletAddress: string,
  planId: string | null,
  quotaDaily: number
): Promise<{ id: string }> {
  const { rows } = await getPool().query(
    `INSERT INTO tenants (wallet_address, kind, plan_id, quota_daily, rate_limit_rpm, max_concurrent)
     VALUES ($1, 'user', $2, $3, 5, 1)
     ON CONFLICT (wallet_address) DO UPDATE SET updated_at = NOW()
     RETURNING id`,
    [walletAddress, planId, quotaDaily]
  )
  return rows[0]
}

// ── 套餐与配额 ────────────────────────────────────────────────────────────

export interface AppliedPlan {
  tenantId: string
  planSlug: string
  quotaDaily: string
  rateLimitRpm: number
  maxConcurrent: number
}

/** 把套餐写到租户上（plan_id + 三项限额），返回 null 表示租户或套餐不存在。 */
export async function applyPlanToTenantRecord(
  tenantId: string,
  planId: string,
  opts: { resetQuota?: boolean; executor?: SqlExecutor } = {}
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
    [tenantId, planId, Boolean(opts.resetQuota)]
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

/** 累加当日已用配额（Redis 不可用时的 DB 回落路径）。 */
export async function incrementTenantQuotaUsed(tenantId: string, tokens: number): Promise<void> {
  await getPool().query(
    'UPDATE tenants SET quota_used = quota_used + $2 WHERE id = $1',
    [tenantId, tokens]
  )
}

// ── 后台治理字段 ──────────────────────────────────────────────────────────

export async function setTenantStatus(tenantId: string, status: string): Promise<void> {
  await getPool().query(
    `UPDATE tenants SET status = $1, updated_at = NOW() WHERE id = $2`,
    [status, tenantId]
  )
}

export async function setTenantAllowParallelTasks(
  tenantId: string,
  value: boolean | null
): Promise<void> {
  await getPool().query(
    `UPDATE tenants SET allow_parallel_tasks = $1, updated_at = NOW() WHERE id = $2`,
    [value, tenantId]
  )
}

export async function setTenantX402SettlementsOverride(
  tenantId: string,
  value: number | null
): Promise<void> {
  await getPool().query(
    `UPDATE tenants SET x402_settlements_override = $1, updated_at = NOW() WHERE id = $2`,
    [value, tenantId]
  )
}

// ── 租户 x402 收款配置 ────────────────────────────────────────────────────

export async function saveTenantX402Payee(
  tenantId: string,
  input: {
    payTo: string
    listingId: string
    listingStatus: string
    serviceName: string | null
    verified: boolean
  }
): Promise<void> {
  await getPool().query(
    `UPDATE tenants
        SET x402_pay_to = $2,
            x402_pay_to_verified = $3,
            x402_listing_id = $4,
            x402_listing_status = $5,
            x402_service_name = $6
      WHERE id = $1`,
    [tenantId, input.payTo, input.verified, input.listingId, input.listingStatus, input.serviceName]
  )
}

export async function clearTenantX402Payee(tenantId: string): Promise<void> {
  await getPool().query(
    `UPDATE tenants
        SET x402_pay_to = NULL,
            x402_pay_to_verified = FALSE,
            x402_listing_id = NULL,
            x402_listing_status = NULL
      WHERE id = $1`,
    [tenantId]
  )
}

export async function setTenantX402Listing(
  tenantId: string,
  listingId: string,
  listingStatus: string
): Promise<void> {
  await getPool().query(
    `UPDATE tenants SET x402_listing_id = $1, x402_listing_status = $2 WHERE id = $3`,
    [listingId, listingStatus, tenantId]
  )
}

/** Keel 条目失效时标记收款地址停用，返回受影响行数。 */
export async function invalidateTenantX402Listing(
  listingId: string,
  listingStatus: string
): Promise<number> {
  const res = await getPool().query(
    `UPDATE tenants
        SET x402_pay_to_verified = FALSE,
            x402_listing_status = $1
      WHERE x402_listing_id = $2
        AND (x402_pay_to_verified = TRUE OR x402_listing_status IS DISTINCT FROM $1)`,
    [listingStatus, listingId]
  )
  return res.rowCount ?? 0
}
