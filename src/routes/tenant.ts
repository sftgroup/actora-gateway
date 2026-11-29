// ---------------------------------------------------------------------------
// Actora Gateway — Tenant Management Routes
// ---------------------------------------------------------------------------

import { Router, Request, Response } from 'express'
import { getPool } from '../lib/db'
import { encryptApiKey, decryptApiKey } from '../lib/crypto'
import { generateApiKey, hashApiKey } from '../middleware/auth'
import { isUuid } from '../services/tenant-keys'
import { setTenantApiKeyHash } from '../platform/services/tenant-store'
// P4-1：4 组 G4 读/写（x402 额度、包额度、收款地址登记）随 U1 迁移。
// 壳层不再 import G4 服务，改为经 U1 内部契约取权威结果并原样透传（契约见 INTERNAL_API §6）。
import { callU1Tenant } from '../platform/services/u1-internal-client'
import { config } from '../config'
import { usdToWei } from '../lib/money'

const router = Router()

// Intersect a plan's platform_models with the platform_api_keys that are
// actually provisioned for that plan. A plan may advertise models (e.g.
// gpt-4o-mini) that have no matching key — surfacing them makes the C-end
// chat model selector offer models that can never run (500 on submit).
// This is the single source of truth for "what platform models can this
// tenant actually use".
async function filterRunnablePlatformModels(planId: string | null, platformModels: any[]): Promise<any[]> {
  if (!planId || !Array.isArray(platformModels) || platformModels.length === 0) return platformModels
  const pool = getPool()
  const { rows } = await pool.query(
    `SELECT DISTINCT provider FROM platform_api_keys WHERE is_active = true AND $1 = ANY(plan_ids)`,
    [planId]
  )
  if (rows.length === 0) return []
  const providers = new Set(rows.map((r: { provider: string }) => r.provider))
  return platformModels.filter((m: any) => m && typeof m.provider === 'string' && providers.has(m.provider))
}

// GET /api/v1/tenant/plans — list purchasable platform subscription tiers
// (R19.3 / D11: shown in the B-end console "Choose a plan" picker and the
// C-end Billing page; buy via POST /api/v1/payments purpose='tenant-plan').
// `priceWei` mirrors the engine-side amount check (USD → wei via
// FIAT_TOKEN_USD_PRICE) so the frontend can fund the exact amount.
router.get('/plans', async (_req: Request, res: Response) => {
  try {
    const pool = getPool()
    const result = await pool.query(
      `SELECT id, name, slug, price_monthly, currency, quota_daily, quota_monthly, max_agents,
              byok_enabled, rate_limit_rpm, max_concurrent, platform_models, features
       FROM plans WHERE is_active = true ORDER BY price_monthly ASC`
    )
    const plans = result.rows.map((p) => {
      const usd = parseFloat(String(p.price_monthly))
      // 未显式配置 FIAT_TOKEN_USD_PRICE 时不做 1:1 换算：否则 $29 会被前端
      // 当成 29 个原生币支付（误收）。此时 price_wei = null，前端只展示免费档。
      const priceWei = config.fiatTokenUsdPriceConfigured && Number.isFinite(usd) && usd > 0
        ? usdToWei(usd).toString()
        : null
      return { ...p, price_wei: priceWei }
    })
    res.json({ plans })
  } catch (err) {
    res.status(500).json({ error: (err as Error).message })
  }
})

// GET /api/v1/tenant/me
router.get('/me', async (req: Request, res: Response) => {
  const tenant = req.tenant

  const pool = getPool()
  // R19.1: B-end tenants register without a plan (plan_id NULL). Guard the plan
  // query so the empty uuid never hits Postgres (string_to_uuid error).
  const planId = tenant!.planId || null
  const planPromise = planId
    ? pool.query(`SELECT name, slug, quota_daily, quota_monthly, max_agents, platform_models, byok_enabled, rate_limit_rpm, max_concurrent, features FROM plans WHERE id = $1`, [planId])
    : Promise.resolve({ rows: [] })
  const [planRow, keysRow, usageRow, hostedRow] = await Promise.all([
    planPromise,
    pool.query(`SELECT id, provider, model, label, endpoint, is_active, is_default, last_validated, created_at FROM tenant_api_keys WHERE tenant_id = $1 ORDER BY created_at DESC`, [tenant!.id]),
    pool.query(`SELECT COALESCE(SUM(tokens_total) FILTER (WHERE created_at > NOW() - INTERVAL '24 hours'), 0) as total_tokens,
                       COALESCE(SUM(tool_calls) FILTER (WHERE created_at > NOW() - INTERVAL '24 hours'), 0) as total_tool_calls,
                       COALESCE(SUM(tokens_total) FILTER (WHERE created_at >= date_trunc('month', NOW())), 0) as month_tokens
                  FROM usage_logs WHERE tenant_id = $1`, [tenant!.id]),
    // T6：在架中心化 Agent 数量（托管额度占用）。
    pool.query(`SELECT COUNT(*)::int AS used FROM agents
                 WHERE source = 'central' AND LOWER(owner) = LOWER($1) AND is_active = true`,
      [tenant!.walletAddress]),
  ])

  const platformModels = await filterRunnablePlatformModels(planId, planRow.rows[0] ? planRow.rows[0].platform_models : [])
  const planFeatures = planRow.rows[0] ? (planRow.rows[0].features || {}) : {}
  const planParallelTasks = typeof planFeatures.parallel_tasks === 'boolean' ? planFeatures.parallel_tasks : true
  // P9: effective capability = tenant override ?? plan.features.parallel_tasks ?? true
  const parallelTasks = req.tenant!.allowParallelTasks ?? planParallelTasks
  const ownKeys = keysRow.rows.map(r => ({
    id: r.id,
    provider: r.provider,
    model: r.model,
    label: r.label,
    endpoint: r.endpoint,
    is_active: r.is_active,
    is_default: r.is_default,
    last_validated: r.last_validated,
    created_at: r.created_at,
  }))

  res.json({
    tenant: {
      id: tenant!.id,
      wallet_address: tenant!.walletAddress,
      status: tenant!.status,
      kind: tenant!.kind,
    },
    plan: planRow.rows[0] ? {
      name: planRow.rows[0].name,
      slug: planRow.rows[0].slug,
      quota_daily: planRow.rows[0].quota_daily,
      quota_used: tenant!.quotaUsed,
      quota_monthly: planRow.rows[0].quota_monthly,
      quota_month_used: parseInt(usageRow.rows[0]?.month_tokens || '0', 10),
      max_agents: planRow.rows[0].max_agents,
      platform_models: platformModels,
      byok_enabled: planRow.rows[0].byok_enabled,
      rate_limit_rpm: planRow.rows[0].rate_limit_rpm,
      max_concurrent: planRow.rows[0].max_concurrent,
      features: planFeatures,
    } : null,
    capabilities: {
      // Integrator-level gate for multi-task / sub-agent (P9)
      parallel_tasks: parallelTasks,
      parallel_tasks_override: req.tenant!.allowParallelTasks,
    },
    own_keys: ownKeys,
    usage_today: {
      total_tokens: parseInt(usageRow.rows[0]?.total_tokens || '0', 10),
      total_tool_calls: parseInt(usageRow.rows[0]?.total_tool_calls || '0', 10),
    },
    // T6：托管额度（在架中心化 Agent 数量 / 套餐上限）。无套餐按 Free 档兜底。
    hosted_agents: {
      used: Number(hostedRow.rows[0]?.used ?? 0),
      limit: Number(planRow.rows[0]?.max_agents ?? (tenant!.maxAgents > 0 ? tenant!.maxAgents : 1)),
      plan: planRow.rows[0]?.slug ?? (tenant!.planSlug || 'free'),
    },
  })
})

/**
 * P4-1：tenant 侧 G4 读/写跨单元转发。以 req.tenant.id 为主体调用 actora-u1
 * 的 /internal/v1/tenant/*，把上游状态码与响应体原样透传（返回结构与错误码不变）。
 * 仅传输失败回 500，与迁移前 DB/服务异常的对外口径一致。
 */
async function forwardToU1(
  req: Request,
  res: Response,
  method: 'GET' | 'POST' | 'DELETE',
  path: string,
): Promise<void> {
  try {
    const body = (req.body ?? {}) as Record<string, unknown>
    const result = await callU1Tenant(method, path, {
      tenantId: req.tenant!.id,
      body: method === 'GET' ? undefined : body,
    })
    res.status(result.status).json(result.body)
  } catch (err) {
    res.status(500).json({ error: (err as Error).message })
  }
}

// GET /api/v1/tenant/x402-quota — 本月 x402 代播结算额度与最近结算
// P4-1：G4 数据随 U1 迁移，壳层原样透传 /internal/v1/tenant/x402-settlement-quota。
router.get('/x402-quota', async (req: Request, res: Response) => {
  await forwardToU1(req, res, 'GET', '/x402-settlement-quota')
})

// GET /api/v1/tenant/credits — 包额度余额（结算次数 / token 分开）
router.get('/credits', async (req: Request, res: Response) => {
  await forwardToU1(req, res, 'GET', '/credits')
})

// ---------------------------------------------------------------------------
// x402 收款地址（P4）：把开发者自己的 EVM 地址登记成 Keel approved listing
// ---------------------------------------------------------------------------
// P4-1：整组（读取 / 挑战 / 登记 / 撤回）随 G4 迁入 actora-u1，壳层按公共路径
// 原样转发到 /internal/v1/tenant/x402-payee，状态码与响应体逐项一致。
// 原有语义：默认免签名直接登记；需要锁定槽位时走「挑战 → 钱包签名 → 提交」加强路径。

// GET /api/v1/tenant/x402/payee — 当前收款地址与登记状态
router.get('/x402/payee', async (req: Request, res: Response) => {
  await forwardToU1(req, res, 'GET', '/x402-payee')
})

// POST /api/v1/tenant/x402/payee/challenge — 取 EIP-712 所有权挑战（10 分钟有效）
router.post('/x402/payee/challenge', async (req: Request, res: Response) => {
  await forwardToU1(req, res, 'POST', '/x402-payee/challenge')
})

// POST /api/v1/tenant/x402/payee — 登记收款地址（默认免签名；可选带签名）
router.post('/x402/payee', async (req: Request, res: Response) => {
  await forwardToU1(req, res, 'POST', '/x402-payee')
})

// DELETE /api/v1/tenant/x402/payee — 撤回收款地址（该 agent 的 x402 停用）
router.delete('/x402/payee', async (req: Request, res: Response) => {
  await forwardToU1(req, res, 'DELETE', '/x402-payee')
})

// GET /api/v1/tenant/endpoints — T7 owner 维度端点健康度聚合
// 跨该租户钱包名下的全部 agent（含中心化托管），一次返回 live/failed/pending/
// delisted 计数与每个端点的探活结果，供开发者控制台与 MCP 工具共用。
router.get('/endpoints', async (req: Request, res: Response) => {
  try {
    const pool = getPool()
    const { rows } = await pool.query(
      `SELECT e.chain, e.agent_id, e.kind, e.url, e.protocol_version, e.is_primary,
              e.status, e.probe_result, e.probed_at, e.retry_after,
              a.name AS agent_name, a.source AS agent_source, a.is_active AS agent_active
         FROM agent_endpoints e
         JOIN agents a ON a.chain = e.chain AND a.id = e.agent_id
        WHERE LOWER(a.owner) = LOWER($1)
        ORDER BY CASE e.status
                   WHEN 'failed' THEN 0 WHEN 'pending' THEN 1
                   WHEN 'live' THEN 2 ELSE 3
                 END,
                 e.probed_at DESC NULLS LAST, e.chain, e.agent_id, e.is_primary DESC, e.kind`,
      [req.tenant!.walletAddress],
    )

    let live = 0
    let failed = 0
    let pending = 0
    let delisted = 0
    let lastProbeAt: Date | null = null

    const endpoints = rows.map((r) => {
      switch (r.status) {
        case 'live': live += 1; break
        case 'failed': failed += 1; break
        case 'pending': pending += 1; break
        default: delisted += 1
      }
      if (r.probed_at) {
        const probed = new Date(r.probed_at)
        if (!lastProbeAt || probed > lastProbeAt) lastProbeAt = probed
      }
      return {
        chain: r.chain,
        agent_id: Number(r.agent_id),
        agent_name: r.agent_name ?? '',
        agent_source: r.agent_source ?? '',
        agent_active: Boolean(r.agent_active),
        kind: r.kind,
        url: r.url,
        protocol_version: r.protocol_version ?? '',
        is_primary: Boolean(r.is_primary),
        status: r.status,
        probe_result: r.probe_result ?? null,
        probed_at: r.probed_at ?? null,
        retry_after: r.retry_after ?? null,
      }
    })

    res.json({
      summary: {
        total: endpoints.length,
        live,
        failed,
        pending,
        delisted,
        last_probe_at: lastProbeAt ? (lastProbeAt as Date).toISOString() : null,
      },
      endpoints,
    })
  } catch (err) {
    res.status(500).json({ error: (err as Error).message })
  }
})

// GET /api/v1/tenant/keys
router.get('/keys', async (req: Request, res: Response) => {
  const pool = getPool()
  const result = await pool.query(
    `SELECT id, provider, model, label, endpoint, is_active, is_default, last_validated, created_at FROM tenant_api_keys WHERE tenant_id = $1 ORDER BY created_at DESC`,
    [req.tenant!.id]
  )
  res.json({ keys: result.rows })
})

// POST /api/v1/tenant/keys
router.post('/keys', async (req: Request, res: Response) => {
  const { provider, endpoint, api_key, model, label } = req.body

  if (!provider || !endpoint || !api_key || !model) {
    res.status(400).json({ error: 'provider, endpoint, api_key, and model are required' })
    return
  }

  const encrypted = encryptApiKey(api_key, config.masterEncryptionKey)

  const pool = getPool()
  // 第一个 Key 自动成为默认；后续新增不抢占已有默认。
  const result = await pool.query(
    `INSERT INTO tenant_api_keys (tenant_id, provider, endpoint, api_key, model, label, is_default)
     VALUES ($1, $2, $3, $4, $5, $6,
       NOT EXISTS (SELECT 1 FROM tenant_api_keys WHERE tenant_id = $1 AND is_default = true))
     RETURNING id, provider, model, label, endpoint, is_active, is_default, created_at`,
    [req.tenant!.id, provider, endpoint, encrypted, model, label || null]
  )

  res.status(201).json({ key: result.rows[0] })
})

// DELETE /api/v1/tenant/keys/:keyId
router.delete('/keys/:keyId', async (req: Request, res: Response) => {
  const pool = getPool()
  // tenant_api_keys.id is a UUID column — a non-UUID id would throw a PG error
  // (unhandled → request hangs → leaks the tenant's concurrency slot), so treat
  // malformed ids as "not found".
  const keyId = String(req.params.keyId)
  if (!isUuid(keyId)) {
    res.status(404).json({ error: 'Key not found' })
    return
  }
  const result = await pool.query(
    `DELETE FROM tenant_api_keys WHERE id = $1 AND tenant_id = $2 RETURNING id, is_default`,
    [keyId, req.tenant!.id]
  )
  if (result.rows.length === 0) {
    res.status(404).json({ error: 'Key not found' })
    return
  }
  // 删除默认 Key 时自动把最新的 active Key 提升为默认，避免游客调用静默失效。
  if (result.rows[0].is_default) {
    await pool.query(
      `UPDATE tenant_api_keys SET is_default = true
        WHERE id = (
          SELECT id FROM tenant_api_keys
           WHERE tenant_id = $1 AND is_active = true
           ORDER BY created_at DESC LIMIT 1
        )`,
      [req.tenant!.id]
    )
  }
  res.json({ deleted: true })
})

// POST /api/v1/tenant/keys/:keyId/default
// 指定游客 / x402 调用使用的默认 Key（每租户最多一个）。
router.post('/keys/:keyId/default', async (req: Request, res: Response) => {
  const pool = getPool()
  const keyId = String(req.params.keyId)
  if (!isUuid(keyId)) {
    res.status(404).json({ error: 'Key not found' })
    return
  }

  const keyRow = await pool.query(
    `SELECT id, is_active FROM tenant_api_keys WHERE id = $1 AND tenant_id = $2`,
    [keyId, req.tenant!.id]
  )
  if (keyRow.rows.length === 0) {
    res.status(404).json({ error: 'Key not found' })
    return
  }
  if (!keyRow.rows[0].is_active) {
    res.status(400).json({ error: 'Only active keys can be set as default' })
    return
  }

  const updated = await pool.query(
    `WITH cleared AS (
       UPDATE tenant_api_keys SET is_default = false
        WHERE tenant_id = $1 AND is_default = true AND id <> $2
     )
     UPDATE tenant_api_keys SET is_default = true
      WHERE id = $2 AND tenant_id = $1 AND is_active = true
      RETURNING id, provider, model, label, endpoint, is_active, is_default, last_validated, created_at`,
    [req.tenant!.id, keyId]
  )

  res.json({ key: updated.rows[0] })
})

// POST /api/v1/tenant/keys/:keyId/validate
router.post('/keys/:keyId/validate', async (req: Request, res: Response) => {
  const pool = getPool()
  const keyId = String(req.params.keyId)
  if (!isUuid(keyId)) {
    res.status(404).json({ error: 'Key not found' })
    return
  }
  const keyRow = await pool.query(
    `SELECT * FROM tenant_api_keys WHERE id = $1 AND tenant_id = $2`,
    [keyId, req.tenant!.id]
  )
  if (keyRow.rows.length === 0) {
    res.status(404).json({ error: 'Key not found' })
    return
  }

  const tk = keyRow.rows[0]
  const key = decryptApiKey(tk.api_key, config.masterEncryptionKey)

  try {
    const testRes = await fetch(`${tk.endpoint}/models`, {
      headers: { Authorization: `Bearer ${key}` },
    })
    if (testRes.ok) {
      await pool.query(
        `UPDATE tenant_api_keys SET is_active = true, last_validated = NOW() WHERE id = $1`,
        [tk.id]
      )
      res.json({ valid: true, provider: tk.provider, endpoint: tk.endpoint })
    } else {
      // 校验失败：停用该 Key；若它原本是默认，自动把最新 active Key 提升为默认。
      const wasDefault = tk.is_default === true
      await pool.query(
        `UPDATE tenant_api_keys SET is_active = false, is_default = false WHERE id = $1`,
        [tk.id]
      )
      if (wasDefault) {
        await pool.query(
          `UPDATE tenant_api_keys SET is_default = true
            WHERE id = (
              SELECT id FROM tenant_api_keys
               WHERE tenant_id = $1 AND is_active = true
               ORDER BY created_at DESC LIMIT 1
            )`,
          [req.tenant!.id]
        )
      }
      res.json({ valid: false, error: `HTTP ${testRes.status}` })
    }
  } catch (err) {
    res.json({ valid: false, error: String(err) })
  }
})

// POST /api/v1/tenant/rotate-key — rotate the platform API key (R19.2)
// Replaces the stored SHA-256 digest with a fresh key and clears any legacy
// plaintext, so the OLD key stops working immediately. The NEW key is returned
// exactly once (keys are never stored in plaintext — this is the recovery path
// for lost keys, per R19.1 D8/T2).
router.post('/rotate-key', async (req: Request, res: Response) => {
  try {
    const newKey = generateApiKey()
    const result = await setTenantApiKeyHash(req.tenant!.id, hashApiKey(newKey), { touch: true })
    if (!result) {
      res.status(404).json({ error: 'Tenant not found' })
      return
    }
    res.json({ api_key: newKey, rotated: true })
  } catch (err) {
    res.status(500).json({ error: (err as Error).message })
  }
})

// GET /api/v1/tenant/usage
router.get('/usage', async (req: Request, res: Response) => {
  const days = parseInt(req.query.days as string || '30', 10)
  // Guard non-numeric / out-of-range days — a NaN here would surface as a PG
  // "interval out of range" error and, in this un-awaited handler, hang the
  // request (see also DELETE /keys/:keyId UUID guard).
  if (!Number.isInteger(days) || days < 1 || days > 365) {
    res.status(400).json({ error: 'days must be an integer between 1 and 365' })
    return
  }
  const pool = getPool()

  const [summaryRow, timelineRows] = await Promise.all([
    pool.query(
      `SELECT
         key_source,
         COALESCE(SUM(tokens_total), 0) as total_tokens,
         COALESCE(SUM(tool_calls), 0) as total_tool_calls,
         COUNT(*) as request_count
       FROM usage_logs
       WHERE tenant_id = $1 AND created_at > NOW() - INTERVAL '1 day' * $2
       GROUP BY key_source`,
      [req.tenant!.id, days]
    ),
    pool.query(
      `SELECT DATE(created_at) as day, key_source, COALESCE(SUM(tokens_total), 0) as tokens
       FROM usage_logs
       WHERE tenant_id = $1 AND created_at > NOW() - INTERVAL '1 day' * $2
       GROUP BY DATE(created_at), key_source
       ORDER BY day`,
      [req.tenant!.id, days]
    ),
  ])

  res.json({
    summary: summaryRow.rows,
    timeline: timelineRows.rows,
  })
})

// GET /api/v1/models
router.get('/models', async (req: Request, res: Response) => {
  const tenant = req.tenant

  const pool = getPool()
  // R19.1: partner tenants have no plan (plan_id NULL) → no platform models.
  const planId = tenant!.planId || null
  const [planRow, keysRow] = await Promise.all([
    planId
      ? pool.query(`SELECT platform_models FROM plans WHERE id = $1`, [planId])
      : Promise.resolve({ rows: [] }),
    pool.query(`SELECT id, provider, model, label FROM tenant_api_keys WHERE tenant_id = $1 AND is_active = true`, [tenant!.id]),
  ])

  res.json({
    platform: await filterRunnablePlatformModels(planId, planRow.rows[0]?.platform_models || []),
    tenant_owned: keysRow.rows.map(r => ({
      id: r.id,
      provider: r.provider,
      model: r.model,
      label: r.label,
    })),
  })
})

// ── T9-2 套餐链下开通申请 ──────────────────────────────────────────────────
// 生产未接 Stripe、链上轨又被 T9-4 定价守卫拦住时，B 端的唯一开通路径：
// 提交申请 → 后台审批（线下收款）→ 审批通过即套用套餐并同步限额。

// POST /api/v1/tenant/plan-requests  { plan_slug? | plan_id?, contact?, note? }
router.post('/plan-requests', async (req: Request, res: Response) => {
  try {
    const tenant = req.tenant!
    const body = (req.body ?? {}) as { plan_slug?: string; plan_id?: string; contact?: string; note?: string }
    const key = body.plan_id || body.plan_slug
    if (!key) {
      res.status(400).json({ error: 'plan_id or plan_slug is required' })
      return
    }
    const pool = getPool()
    const plan = await pool.query(
      `SELECT id, slug, name, price_monthly FROM plans
        WHERE is_active = true AND ${body.plan_id ? 'id = $1' : 'slug = $1'}`,
      [key],
    )
    if (plan.rowCount === 0) {
      res.status(404).json({ error: 'Plan not found or inactive' })
      return
    }
    const pending = await pool.query(
      `SELECT id FROM tenant_plan_requests WHERE tenant_id = $1 AND status = 'pending' LIMIT 1`,
      [tenant.id],
    )
    if (pending.rowCount) {
      res.status(409).json({ error: 'A pending plan request already exists', requestId: pending.rows[0].id })
      return
    }
    const { rows } = await pool.query(
      `INSERT INTO tenant_plan_requests (tenant_id, plan_id, contact, note)
       VALUES ($1, $2, $3, $4)
       RETURNING id, tenant_id, plan_id, status, contact, note, created_at`,
      [tenant.id, plan.rows[0].id, body.contact ?? null, body.note ?? null],
    )
    res.status(201).json({ request: { ...rows[0], plan_slug: plan.rows[0].slug, plan_name: plan.rows[0].name } })
  } catch (err: any) {
    // 并发提交时由部分唯一索引兜底。
    if (err?.code === '23505') {
      res.status(409).json({ error: 'A pending plan request already exists' })
      return
    }
    res.status(500).json({ error: err.message })
  }
})

// GET /api/v1/tenant/plan-requests — 自己最近的申请（含审批结果）
router.get('/plan-requests', async (req: Request, res: Response) => {
  try {
    const { rows } = await getPool().query(
      `SELECT r.id, r.plan_id, p.slug AS plan_slug, p.name AS plan_name, p.price_monthly,
              r.status, r.contact, r.note, r.decision_note, r.decided_at, r.created_at
         FROM tenant_plan_requests r
         JOIN plans p ON p.id = r.plan_id
        WHERE r.tenant_id = $1
        ORDER BY r.created_at DESC
        LIMIT 50`,
      [req.tenant!.id],
    )
    res.json({ requests: rows })
  } catch (err: any) {
    res.status(500).json({ error: err.message })
  }
})

export default router
