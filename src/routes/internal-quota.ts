// Actora Gateway — Internal Quota Check
// Called by the Conversation Service after it has resolved the LLM source.
// Only platform-key runs consume the tenant's token quota, and the resolver is
// the only place that can see every BYOK path (request headers AND persistent
// tenant_llm_configs keys). Checking quota here — rather than pre-emptively in
// the gateway — avoids 429-ing runs that would have used the caller's own key.
//
// Guarded by X-Orchestrate-Token, the same trust boundary used by
// /internal/orchestrate and /internal/task-billing.

import { Router, Request, Response } from 'express'
import { config } from '../config'
import { getPool } from '../lib/db'
import { checkTenantQuota } from '../services/tenant-quota'

const router = Router()

router.use((req: Request, res: Response, next: () => void) => {
  const token = String(req.headers['x-orchestrate-token'] || '')
  if (!config.orchestrateToken || token !== config.orchestrateToken) {
    res.status(401).json({ error: 'Unauthorized' })
    return
  }
  next()
})

// GET /api/v1/internal/quota-check?wallet=0x...
// Returns { exceeded: false } when the caller still has quota (or has no tenant
// record — anonymous x402 runs never meter against a plan).
router.get('/', async (req: Request, res: Response) => {
  try {
    const wallet = String(req.query.wallet || '').trim()
    if (!wallet || wallet === 'unknown') {
      res.json({ exceeded: false, reason: 'no tenant' })
      return
    }

    const { rows } = await getPool().query<{
      id: string
      quota_daily: string | number
      quota_monthly: string | number | null
    }>(
      `SELECT t.id, t.quota_daily, p.quota_monthly
         FROM tenants t
         LEFT JOIN plans p ON p.id = t.plan_id
        WHERE t.wallet_address = $1
        LIMIT 1`,
      [wallet],
    )
    const tenant = rows[0]
    if (!tenant) {
      res.json({ exceeded: false, reason: 'no tenant' })
      return
    }

    // 月配额在 plans 表（tenants 只有 quota_daily）；plan_id 缺失时按日额 ×30
    // 兜底，避免把 0 当作额度传给 checkTenantQuota（0 现在表示「无额度」）。
    const quotaDaily = Number(tenant.quota_daily)
    const quotaMonthly = tenant.quota_monthly == null
      ? quotaDaily * 30
      : Number(tenant.quota_monthly)

    const exceeded = await checkTenantQuota(tenant.id, {
      quotaDaily,
      quotaMonthly,
    })
    if (!exceeded) {
      res.json({ exceeded: false })
      return
    }

    res.json({
      exceeded: true,
      limit_type: exceeded.limitType,
      limit: exceeded.limit,
      used: exceeded.used,
    })
  } catch (err) {
    res.status(500).json({ error: (err as Error).message })
  }
})

export default router
