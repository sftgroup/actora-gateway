// ---------------------------------------------------------------------------
// Actora Gateway — 平台 LLM token 记账 + token 包扣减（P4）
// ---------------------------------------------------------------------------
// 消耗顺序：月度套餐额度 → token 包（`tenant_credits(kind='tokens')`）。
//
//   · 判定（收费前）：`checkTenantQuota` 发现月额度用尽时，只要包额度有余量就放行；
//   · 记账（响应后）：先累加日 / 月计数，再把「本次用量中超出月额度的部分」
//     从包额度扣掉。
//
// 并发安全：先原子累加月计数（Redis INCRBY 返回累加后的值），再据此算本次溢出，
//   避免并发请求都按同一个 before 值重复扣包。
// Redis 不可用时不扣包（无法判定溢出），只做 DB 计数兜底。
// ---------------------------------------------------------------------------

import { getPool } from '../lib/db'
import { updateQuota } from '../middleware/rate-limiter'
import { consumeCredits, getCreditBalance } from './tenant-credits'
import { log } from './chain-data-reader'
import type { TokenBillingPort } from '../shared/contracts'

/** 租户的自然月 token 额度（无套餐时回落 Free 套餐价目）。 */
export async function resolveMonthlyLimit(tenantId: string): Promise<number> {
  const { rows } = await getPool().query(
    `SELECT COALESCE(p.quota_monthly, fp.quota_monthly, 0) AS monthly
       FROM tenants t
       LEFT JOIN plans p ON p.id = t.plan_id
       LEFT JOIN plans fp ON fp.slug = 'free' AND fp.is_active = TRUE
      WHERE t.id = $1`,
    [tenantId],
  )
  return Number(rows[0]?.monthly ?? 0)
}

/**
 * 从 token 包扣减溢出用量（余额不足时按可用余额扣，不抛错）。
 * @returns 实际扣减的 token 数
 */
export async function consumeTokenOverflow(tenantId: string, overflow: number): Promise<number> {
  if (!Number.isSafeInteger(overflow) || overflow <= 0) return 0

  const balance = await getCreditBalance(tenantId, 'tokens')
  const available = balance > BigInt(Number.MAX_SAFE_INTEGER)
    ? Number.MAX_SAFE_INTEGER
    : Number(balance)
  const take = Math.min(overflow, available)
  if (take <= 0) {
    log.warn(`token credits exhausted: tenant=${tenantId} needed=${overflow}`)
    return 0
  }

  const consumed = await consumeCredits(tenantId, 'tokens', take)
  if (!consumed) {
    log.warn(`token credits consume raced: tenant=${tenantId} take=${take}`)
    return 0
  }
  if (take < overflow) {
    log.warn(`token credits shortfall: tenant=${tenantId} needed=${overflow} took=${take}`)
  }
  return take
}

/**
 * 平台 LLM 用量记账（fire-and-forget 调用方负责 catch）：
 * 1. 原子累加日 / 月计数；
 * 2. 超出月额度的部分从 token 包扣减。
 */
export async function billPlatformTokens(tenantId: string, tokens: number): Promise<void> {
  if (!Number.isSafeInteger(tokens) || tokens <= 0) return

  const monthlyAfter = await updateQuota(tenantId, tokens)
  // Redis 不可用：没有可信的月度累计值，跳过包扣减（避免误扣）。
  if (monthlyAfter === null) return

  const limit = await resolveMonthlyLimit(tenantId)
  if (limit <= 0) return

  // before = monthlyAfter - tokens；本次溢出 = 越过额度线的部分。
  const overflow = Math.min(tokens, Math.max(0, monthlyAfter - limit))
  if (overflow <= 0) return

  await consumeTokenOverflow(tenantId, overflow)
}

/** P3-2b：G3 → G4 端口薄绑定（函数体一字不改；绑定由 G1 在 index.ts 装配）。 */
export const tokenBillingPort: TokenBillingPort = { billPlatformTokens }
