// ---------------------------------------------------------------------------
// Actora Gateway — 租户配额判定（日 / 月，基于 usage_logs 实算）
// ---------------------------------------------------------------------------
// rate-limiter 的日配额依赖 Redis 计数器（Redis 不可用时整层旁路）；本模块用
// usage_logs 直接聚合，供不走 /api/v1 限流链的入口（如 MCP 测试代理）使用，
// 也供 /tenant/me 展示当月用量。
// ---------------------------------------------------------------------------

import { getPool } from '../lib/db'

export interface QuotaExceeded {
  limitType: 'daily_quota' | 'monthly_quota'
  limit: number
  used: number
}

export interface TenantQuotaLimits {
  quotaDaily: number
  quotaMonthly: number
}

/** 近 24h / 自然月已用 token（usage_logs 口径）。 */
export async function readTenantUsage(tenantId: string): Promise<{ daily: number; monthly: number }> {
  const { rows } = await getPool().query(
    `SELECT COALESCE(SUM(tokens_total) FILTER (WHERE created_at > NOW() - INTERVAL '24 hours'), 0) AS daily,
            COALESCE(SUM(tokens_total) FILTER (WHERE created_at >= date_trunc('month', NOW())), 0) AS monthly
       FROM usage_logs WHERE tenant_id = $1`,
    [tenantId],
  )
  return { daily: Number(rows[0]?.daily ?? 0), monthly: Number(rows[0]?.monthly ?? 0) }
}

/**
 * 判定是否超配额。0 表示不限（B 端无套餐 / 自定义额度），直接放行。
 * 日与月同时超限时优先返回日配额（恢复更快）。
 */
export async function checkTenantQuota(tenantId: string, limits: TenantQuotaLimits): Promise<QuotaExceeded | null> {
  if (limits.quotaDaily <= 0 && limits.quotaMonthly <= 0) return null
  const usage = await readTenantUsage(tenantId)
  if (limits.quotaDaily > 0 && usage.daily >= limits.quotaDaily) {
    return { limitType: 'daily_quota', limit: limits.quotaDaily, used: usage.daily }
  }
  if (limits.quotaMonthly > 0 && usage.monthly >= limits.quotaMonthly) {
    return { limitType: 'monthly_quota', limit: limits.quotaMonthly, used: usage.monthly }
  }
  return null
}

/** 粗略 token 估算（4 字符 ≈ 1 token）：MCP 代理没有上游 usage，只能按载荷估。 */
export function estimateTokens(...parts: string[]): number {
  const chars = parts.reduce((sum, p) => sum + p.length, 0)
  return Math.ceil(chars / 4)
}
