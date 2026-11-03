// ---------------------------------------------------------------------------
// Actora Gateway — Rate Limiter Middleware
// ---------------------------------------------------------------------------
// Three-layer rate limiting:
//   1. Global IP-level (express-rate-limit)
//   2. Per-tenant RPM (Redis sliding window)
//   3. Per-tenant daily quota (Redis counter + DB fallback)
//   4. Per-tenant concurrency control (Redis)
// ---------------------------------------------------------------------------

import { Request, Response, NextFunction } from 'express'
import Redis from 'ioredis'
import { config } from '../config'
import { getPool } from '../lib/db'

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

    // 2. Daily quota check (only for platform mode)
    if (tenant.quotaDaily > 0) {
      const quotaKey = `quota:${tenant.id}`
      const used = await r.get(quotaKey)
      const current = used ? parseInt(used, 10) : tenant.quotaUsed
      if (current >= tenant.quotaDaily) {
        res.status(429).json({
          error: 'Daily quota exceeded. Upgrade your plan or switch to BYOK mode.',
          limit: tenant.quotaDaily,
          used: current,
          limit_type: 'daily_quota',
        })
        return
      }
    }

    // 2b. Monthly quota（自然月窗口；与日配额并列，超限同样 429）
    if (tenant.quotaMonthly > 0) {
      const monthKey = quotaMonthKey(tenant.id)
      const usedMonth = parseInt((await r.get(monthKey)) ?? '0', 10)
      if (usedMonth >= tenant.quotaMonthly) {
        res.status(429).json({
          error: 'Monthly quota exceeded. Upgrade your plan or switch to BYOK mode.',
          limit: tenant.quotaMonthly,
          used: usedMonth,
          limit_type: 'monthly_quota',
        })
        return
      }
    }

    // 3. Concurrency check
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

export async function updateQuota(tenantId: string, tokens: number): Promise<void> {
  const r = getRedis()
  if (r) {
    const quotaKey = `quota:${tenantId}`
    await r.incrby(quotaKey, tokens)
    await r.expire(quotaKey, 86400)
    const monthKey = quotaMonthKey(tenantId)
    await r.incrby(monthKey, tokens)
    await r.expire(monthKey, 32 * 86400)
  } else {
    await getPool().query(
      'UPDATE tenants SET quota_used = quota_used + $2 WHERE id = $1',
      [tenantId, tokens]
    )
  }
}
