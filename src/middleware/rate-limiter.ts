// ---------------------------------------------------------------------------
// AgentX Gateway — Rate Limiter Middleware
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
import { getActiveTokenPackBalance, consumeTokenPacks } from '../services/token-packs'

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
        // 超额 token 包（§7.1）：套餐配额耗尽但仍有活跃包余额 → 放行（消耗见 updateQuota）
        const packBalance = await getActiveTokenPackBalance(tenant.id)
        if (packBalance <= 0) {
          res.status(429).json({
            error: 'Daily quota exceeded. Upgrade your plan or switch to BYOK mode.',
            limit: tenant.quotaDaily,
            used: current,
            limit_type: 'daily_quota',
          })
          return
        }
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

async function getTenantQuotaDaily(tenantId: string): Promise<number> {
  try {
    const { rows } = await getPool().query('SELECT quota_daily FROM tenants WHERE id = $1', [tenantId])
    return Number(rows[0]?.quota_daily ?? 0)
  } catch {
    return 0
  }
}

export async function updateQuota(tenantId: string, tokens: number): Promise<void> {
  const r = getRedis()
  if (r) {
    const quotaKey = `quota:${tenantId}`
    const used = parseInt((await r.get(quotaKey)) ?? '0', 10)
    // 超额 token 包（§7.1）：套餐配额 → token 包；超出 quota_daily 的部分扣活跃包
    if (tokens > 0) {
      const quotaDaily = await getTenantQuotaDaily(tenantId)
      const overage = Math.max(0, used + tokens - quotaDaily)
      if (overage > 0) {
        await consumeTokenPacks(tenantId, overage).catch(() => {})
      }
    }
    await r.incrby(quotaKey, tokens)
    await r.expire(quotaKey, 86400)
  } else {
    const pool = getPool()
    const { rows } = await pool.query(
      'SELECT quota_daily, quota_used FROM tenants WHERE id = $1',
      [tenantId]
    )
    const quotaDaily = Number(rows[0]?.quota_daily ?? 0)
    const quotaUsed = Number(rows[0]?.quota_used ?? 0)
    const overage = Math.max(0, quotaUsed + tokens - quotaDaily)
    if (overage > 0) {
      await consumeTokenPacks(tenantId, overage).catch(() => {})
    }
    await pool.query(
      `UPDATE tenants SET quota_used = quota_used + $2 WHERE id = $1`,
      [tenantId, tokens]
    )
  }
}
