// ---------------------------------------------------------------------------
// Actora Gateway — 租户配额判定（日 / 月，Redis 实时计数 + usage_logs 兜底）
// ---------------------------------------------------------------------------
// 配额只在平台 LLM 路径上生效（chat / agent-runs / chat-tasks）；mcp-test 只
// 记 usage_logs 审计，不消耗 token 配额。
// 全局 rate-limiter 不再做 token 配额，避免误伤 BYOK / Agent 转发流量。
// 限额恒为正数（schema CHECK 约束），0 不再表示「不限」。
// ---------------------------------------------------------------------------

import { getPool } from '../lib/db'
import { getRedis, quotaMonthKey } from '../middleware/rate-limiter'
import { getCreditBalance } from './tenant-credits'
import type { TenantQuotaPort } from '../shared/contracts'

export interface QuotaExceeded {
  limitType: 'daily_quota' | 'monthly_quota'
  limit: number
  used: number
}

export interface TenantQuotaLimits {
  quotaDaily: number
  quotaMonthly: number
}

/**
 * 近 24h / 自然月已用 token。
 * 统计 key_source 为 'platform'（调用方自己的平台套餐）与 'platform_agent'
 * （Agent 平台 LLM 兜底，P6），与 updateQuota 的 Redis 计数同口径：
 * BYOK（'tenant_owned'）和 MCP 代理（'mcp_test'）不消耗平台 LLM 配额。
 */
export async function readTenantUsage(tenantId: string): Promise<{ daily: number; monthly: number }> {
  const { rows } = await getPool().query(
    `SELECT COALESCE(SUM(tokens_total) FILTER (WHERE created_at > NOW() - INTERVAL '24 hours'), 0) AS daily,
            COALESCE(SUM(tokens_total) FILTER (WHERE created_at >= date_trunc('month', NOW())), 0) AS monthly
       FROM usage_logs
      WHERE tenant_id = $1 AND key_source IN ('platform', 'platform_agent')`,
    [tenantId],
  )
  return { daily: Number(rows[0]?.daily ?? 0), monthly: Number(rows[0]?.monthly ?? 0) }
}

/**
 * 读取租户的日 / 月 token 限额（平台 LLM 兜底执行前自查用）。
 * 与 /internal/quota-check 同口径：无套餐时月额度按日额度 × 30。
 * 租户不存在返回 0（fail-closed）。
 */
export async function readTenantQuotaLimits(tenantId: string): Promise<TenantQuotaLimits> {
  const { rows } = await getPool().query(
    `SELECT t.quota_daily, p.quota_monthly
       FROM tenants t
  LEFT JOIN plans p ON p.id = t.plan_id
      WHERE t.id = $1
      LIMIT 1`,
    [tenantId],
  )
  const row = rows[0]
  if (!row) return { quotaDaily: 0, quotaMonthly: 0 }
  const quotaDaily = Number(row.quota_daily ?? 0)
  const quotaMonthly =
    row.quota_monthly == null ? quotaDaily * 30 : Number(row.quota_monthly)
  return { quotaDaily, quotaMonthly }
}

/**
 * 读取已用 token：优先 Redis 实时计数（与 updateQuota 同口径），Redis 不可用
 * 时回落到 usage_logs 聚合。日/月均为正数限额，0 不再表示「不限」。
 */
export async function readQuotaUsage(tenantId: string): Promise<{ daily: number; monthly: number }> {
  const r = getRedis()
  if (r) {
    try {
      const [daily, monthly] = await Promise.all([
        r.get(`quota:${tenantId}`),
        r.get(quotaMonthKey(tenantId)),
      ])
      return {
        daily: daily ? parseInt(daily, 10) || 0 : 0,
        monthly: monthly ? parseInt(monthly, 10) || 0 : 0,
      }
    } catch {
      /* Redis 命令失败 → 回落 DB 聚合 */
    }
  }
  return readTenantUsage(tenantId)
}

/**
 * 判定是否超配额。配额必须为正数（schema 已用 CHECK 约束保证）；若传入 0 或
 * 负数，视为「无额度」——任何用量都判超限，不再放行。
 * 日与月同时超限时优先返回日配额（恢复更快）。
 *
 * 月度额度用尽后回落到 token 包（`tenant_credits`）：只要包余额 > 0 就放行，
 * 实际溢出用量由 `token-credits.billPlatformTokens` 在响应后从包里扣减。
 * 日额度是防滥用硬闸，包额度不能延长。
 */
export async function checkTenantQuota(tenantId: string, limits: TenantQuotaLimits): Promise<QuotaExceeded | null> {
  // pg 的 BIGINT 以字符串返回，统一转成 number 再比较 / 回传。
  const dailyLimit = Number(limits.quotaDaily)
  const monthlyLimit = Number(limits.quotaMonthly)
  const usage = await readQuotaUsage(tenantId)
  if (usage.daily >= dailyLimit) {
    return { limitType: 'daily_quota', limit: dailyLimit, used: usage.daily }
  }
  if (usage.monthly >= monthlyLimit) {
    const credits = await getCreditBalance(tenantId, 'tokens')
    if (credits <= 0n) {
      return { limitType: 'monthly_quota', limit: monthlyLimit, used: usage.monthly }
    }
  }
  return null
}

// P3-2a 纯逻辑下沉：estimateTokens 已迁至 shared/tokens.ts，本文件 re-export，
// 本域调用方（import 自 services/tenant-quota）无需改动。
export { estimateTokens } from '../shared/tokens'

/** P3-2b：G3 → G4 端口薄绑定（函数体一字不改；绑定由 G1 在 index.ts 装配）。 */
export const tenantQuotaPort: TenantQuotaPort = { check: checkTenantQuota }
