// ---------------------------------------------------------------------------
// Actora Gateway — Rate Limiter Middleware
// ---------------------------------------------------------------------------
// Two-layer rate limiting (per tenant):
//   1. Per-tenant RPM (Redis sliding window)
//   2. Per-tenant concurrency control (Redis)
//
// Token quota (daily / monthly) is enforced ONLY on platform-LLM paths
// (chat.ts, agent-runs.ts, chat-tasks.ts, agent-mcp-test.ts) via
// checkTenantQuota(). It deliberately does not run here: the global middleware
// cannot tell platform-LLM traffic from BYOK / agent-proxy traffic, and
// blocking the latter would break the documented "switch to BYOK" fallback.
// ---------------------------------------------------------------------------

import { Request, Response, NextFunction } from 'express'
import Redis from 'ioredis'
import { config } from '../config'
import { incrementTenantQuotaUsed } from '../platform/services/tenant-store'

let redis: Redis | null = null

export function getRedis(): Redis | null {
  if (!redis) {
    redis = new Redis(config.redisUrl, { lazyConnect: true })
    redis.connect().catch(() => {
      redis = null
    })
  }
  return redis
}

export async function tenantRateLimiter(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  const tenant = req.tenant
  if (!tenant) {
    next()
    return
  }

  const r = getRedis()
  if (!r) {
    next()
    return
  }

  try {
    // 1. RPM check
    const rpmKey = `rpm:${tenant.id}`
    const rpmCurrent = await r.incr(rpmKey)
    if (rpmCurrent === 1) {
      await r.expire(rpmKey, 60)
    }
    if (rpmCurrent > tenant.rateLimitRpm) {
      res.status(429).json({
        error: 'Rate limit exceeded',
        retry_after: 60,
        limit: tenant.rateLimitRpm,
        limit_type: 'rpm',
      })
      return
    }

    // 2. Concurrency check
    const concurrencyKey = `concurrent:${tenant.id}`
    const currentConcurrent = await r.incr(concurrencyKey)
    await r.expire(concurrencyKey, 300)
    if (currentConcurrent > tenant.maxConcurrent) {
      await r.decr(concurrencyKey)
      res.status(429).json({
        error: 'Too many concurrent requests',
        limit: tenant.maxConcurrent,
        limit_type: 'concurrency',
      })
      return
    }

    // Release the slot exactly once. Listen to BOTH 'finish' (normal response
    // sent) and 'close' (client aborted mid-request / SSE disconnect) — a hung
    // or aborted response that never "finishes" would otherwise leak the slot
    // and spuriously 429 the tenant until the Redis key expires.
    let released = false
    const release = () => {
      if (released) return
      released = true
      r.decr(concurrencyKey).catch(() => {})
    }
    res.on('finish', release)
    res.on('close', release)

    next()
  } catch {
    next()
  }
}

/** 自然月窗口 key（如 quota:month:<id>:2026-11）。 */
export function quotaMonthKey(tenantId: string, now: Date = new Date()): string {
  const stamp = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, '0')}`
  return `quota:month:${tenantId}:${stamp}`
}

/**
 * 累加日 / 月 token 计数。
 * @returns 累加后的自然月用量；Redis 不可用（回落 DB 计数）时返回 null，
 *          调用方无法据此判定「月度溢出」，应跳过包额度扣减。
 */
export async function updateQuota(tenantId: string, tokens: number): Promise<number | null> {
  const r = getRedis()
  if (r) {
    const quotaKey = `quota:${tenantId}`
    await r.incrby(quotaKey, tokens)
    await r.expire(quotaKey, 86400)
    const monthKey = quotaMonthKey(tenantId)
    const monthly = await r.incrby(monthKey, tokens)
    await r.expire(monthKey, 32 * 86400)
    return Number(monthly)
  }
  await incrementTenantQuotaUsed(tenantId, tokens)
  return null
}
