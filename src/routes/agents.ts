// ---------------------------------------------------------------------------
// ── Agents API (public, read-only)
// ---------------------------------------------------------------------------
// GET /api/v1/agents          → list agents (filter + pagination)
// GET /api/v1/agents/count    → total / active counts
// GET /api/v1/agents/:id      → single agent detail
// ---------------------------------------------------------------------------

import { Router, Request, Response } from 'express'
import { ZERO_ADDRESS } from '../lib/constants'
import { getPool } from '../lib/db'
import { getAgentSpec, listAgentEndpoints } from '../services/agent-spec'
import { agentOwnerLlmPort, agentReputationPort } from '../shared/contracts'
import { listPlanUsdCents } from '../services/plan-usd-prices'

const router = Router()

// ── Query param helpers ─────────────────────────────────────────────────────

function parseBool(value: unknown, fallback = false): boolean {
  if (typeof value === 'string') return ['true', '1', 'yes'].includes(value.toLowerCase())
  return fallback
}

function parseIntOptional(value: unknown): number | null {
  if (typeof value !== 'string') return null
  const n = parseInt(value, 10)
  return Number.isFinite(n) ? n : null
}

/** DB chain 白名单（ethereum/base 为预留链，DB 暂无数据时返回空列表）。 */
const CHAIN_VALUES = new Set(['bsc', 'central', 'ethereum', 'base'])

/** 未显式传 chain 时的跨链查找优先级（未知链排在最后）。 */
const CHAIN_PRIORITY = ['central', 'bsc', 'ethereum', 'base']

/** 解析 chain 查询参数；非法/缺省返回 fallback。 */
function resolveChainParam(raw: unknown, fallback: string): string {
  const v = typeof raw === 'string' ? raw.trim().toLowerCase() : ''
  return CHAIN_VALUES.has(v) ? v : fallback
}

/**
 * 市场可见性（P1.13 + P2.5 + 067）：
 *   - 中心化 agent 始终可见（平台自建，chain='central'）；
 *   - 链上 agent 必须在 platform_agents 白名单内（未确权的 90 万+ 外部 agent 不可见）；
 *   - 外部认领（source='claimed'）的 agent 还必须有 public 的上架记录，
 *     且该 agent 有一个 live 的主端点（067：端点是唯一事实源，不再信 listing.status）。
 * 用 `agents.` 前缀，保证可安全拼进任意单表查询。
 */
const MARKET_VISIBILITY_SQL = `(
  agents.source = 'central'
  OR (
    EXISTS (
      SELECT 1 FROM platform_agents pa
       WHERE pa.chain = agents.chain AND pa.agent_id = agents.id
    )
    AND (
      NOT EXISTS (
        SELECT 1 FROM platform_agents pc
         WHERE pc.chain = agents.chain AND pc.agent_id = agents.id AND pc.source = 'claimed'
      )
      OR EXISTS (
        SELECT 1 FROM agent_listings l
         WHERE l.chain = agents.chain AND l.agent_id = agents.id
           AND l.visibility = 'public'
           AND EXISTS (
             SELECT 1 FROM agent_endpoints e
              WHERE e.chain = l.chain AND e.agent_id = l.agent_id
                AND e.is_primary AND e.status = 'live'
           )
      )
    )
  )
)`

/** 上架后可见：public 上架记录 + 一个 live 的主端点（端点表是事实源）。 */
const PUBLIC_LISTED_SQL = `EXISTS (
  SELECT 1 FROM agent_listings l
   WHERE l.chain = agents.chain AND l.agent_id = agents.id
     AND l.visibility = 'public'
     AND EXISTS (
       SELECT 1 FROM agent_endpoints e
        WHERE e.chain = l.chain AND e.agent_id = l.agent_id
          AND e.is_primary AND e.status = 'live'
     )
)`

/**
 * 中心化 Agent 的市场列表可见性：public 上架 + 启用。
 * 「中心化」只表示护照在平台库，与托管方式无关：
 *   - 自托管（开发者声明了外部端点）→ 主端点必须 live（探活通过才可见）；
 *   - 平台托管（没有外部端点，平台自己就是运行时）→ 无需端点。
 */
const CENTRAL_LISTED_SQL = `EXISTS (
  SELECT 1 FROM agent_listings l
   WHERE l.chain = agents.chain AND l.agent_id = agents.id
     AND l.visibility = 'public'
     AND agents.is_active
     AND (
       NOT EXISTS (
         SELECT 1 FROM agent_endpoints e
          WHERE e.chain = l.chain AND e.agent_id = l.agent_id AND e.is_primary
       )
       OR EXISTS (
         SELECT 1 FROM agent_endpoints e
          WHERE e.chain = l.chain AND e.agent_id = l.agent_id
            AND e.is_primary AND e.status = 'live'
       )
     )
)`

/**
 * 市场**列表**可见性（2026-10-31）：中心化 Agent 也必须先上架。
 * 「发布 ≠ 上架」——发布会创建 Agent，但只有点过「上架」（自托管还需探活通过）
 * 才出现在市场列表。详情读取仍用 MARKET_VISIBILITY_SQL（中心化始终可直链访问）。
 */
const MARKET_LIST_VISIBILITY_SQL = `(
  (agents.source = 'central' AND ${CENTRAL_LISTED_SQL})
  OR (
    agents.source <> 'central'
    AND EXISTS (
      SELECT 1 FROM platform_agents pa
       WHERE pa.chain = agents.chain AND pa.agent_id = agents.id
    )
    AND (
      NOT EXISTS (
        SELECT 1 FROM platform_agents pc
         WHERE pc.chain = agents.chain AND pc.agent_id = agents.id AND pc.source = 'claimed'
      )
      OR ${PUBLIC_LISTED_SQL}
    )
  )
)`

/**
 * Sandbox 分区可见性（D1）：只列「未上链、仍在工作台」的沙盒 Agent。
 * 沙盒不写 platform_agents / agent_listings / agent_endpoints，也不参与主目录
 * 的搜索与排名；上线（publish 置 is_active=false + superseded_by）后自动退出。
 * 必须显式传 `?source=sandbox` 才会走到这里 —— 默认列表行为保持不变。
 */
const SANDBOX_LIST_SQL = `(
  agents.chain = 'sandbox'
  AND agents.source = 'sandbox'
  AND agents.is_active
  AND agents.superseded_by IS NULL
)`

// ── List agents (filter + pagination) ───────────────────────────────────────

router.get('/', async (req: Request, res: Response) => {
  try {
    const pool = getPool()

    const activeOnly = parseBool(req.query.activeOnly)
    const capabilities = typeof req.query.capabilities === 'string'
      ? req.query.capabilities.split(',').map((s) => s.trim()).filter(Boolean)
      : []
    const category = typeof req.query.category === 'string' ? req.query.category.trim().toLowerCase() : ''
    const source = typeof req.query.source === 'string' ? req.query.source.trim().toLowerCase() : ''
    // chain 过滤（'' = 全部链）：内部测试链 / bsc / central（多链市场，BSC 开通后）
    const chain = resolveChainParam(req.query.chain, '')
    // excludeChain：从列表中排除某条链。生产市场用它把 内部测试链（内部测试网，内部测试币 不对外）
    // 的 Agent 挡在对外列表外，而索引器仍照常同步该链（内部工具/网关仍需读到）。
    const excludeChain = resolveChainParam(req.query.excludeChain, '')
    const fromId = parseIntOptional(req.query.fromId)
    const toId = parseIntOptional(req.query.toId)
    const page = Math.max(1, parseIntOptional(req.query.page) ?? 1)
    const pageSize = Math.min(100, Math.max(1, parseIntOptional(req.query.pageSize) ?? 50))
    // 市场排序：默认按 id 倒序；`sort=reputation` 使用「成功率 × 样本置信度」
    // 加权排序（声誉，而非补偿）。未观测的 Agent 排在已观测之后。
    const sort = typeof req.query.sort === 'string' ? req.query.sort.trim().toLowerCase() : ''
    // owner：按持有者过滤（大小写不敏感）。canonical IdentityRegistry 是标准 ERC-721
    // （非 Enumerable），链上无法按 owner 枚举自有 Agent，前端的「我的 Agent」列表走这里。
    const owner = typeof req.query.owner === 'string' ? req.query.owner.trim().toLowerCase() : ''

    // D1：Sandbox 是独立分区（显式 source=sandbox），不复用主目录可见性，
    // 也不接受 chain / excludeChain 过滤（沙盒只有一个虚拟链域）。
    const sandboxOnly = source === 'sandbox'

    const where: string[] = [sandboxOnly ? SANDBOX_LIST_SQL : MARKET_LIST_VISIBILITY_SQL]
    const params: unknown[] = []

    if (activeOnly) {
      params.push(true)
      where.push(`is_active = $${params.length}`)
    }
    if (chain && !sandboxOnly) {
      params.push(chain)
      where.push(`chain = $${params.length}`)
    }
    if (excludeChain && !sandboxOnly) {
      params.push(excludeChain)
      where.push(`chain <> $${params.length}`)
    }
    if (category) {
      params.push(category)
      where.push(`category = $${params.length}`)
    }
    if (owner) {
      params.push(owner)
      where.push(`LOWER(owner) = $${params.length}`)
    }
    if (capabilities.length > 0) {
      params.push(capabilities)
      where.push(`capabilities && $${params.length}`)
    }
    // sandbox 已在 SANDBOX_LIST_SQL 里限定 source，不再追加 source 过滤。
    if (source === 'chain' || source === 'central') {
      params.push(source)
      where.push(`source = $${params.length}`)
    }
    if (fromId !== null) {
      params.push(fromId)
      where.push(`id >= $${params.length}`)
    }
    if (toId !== null) {
      params.push(toId)
      where.push(`id <= $${params.length}`)
    }
    const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''

    // 沙盒分区固定按新建时间；主目录支持 sort=reputation。
    const orderSql =
      sandboxOnly ? 'created_at DESC'
      : sort === 'reputation'
        ? `(
             SELECT COALESCE(b.success_rate, 0) * (LEAST(b.observation_count, 20)::numeric / 20)
               FROM agent_reputation_buckets b
              WHERE b.chain = agents.chain AND b.agent_id = agents.id
           ) DESC NULLS LAST, id DESC`
        : 'id DESC'

    const [{ rows }] = await Promise.all([
      pool.query(
        `SELECT chain, id, owner, name, description, tags, capabilities, skills, category, is_active,
                source, agent_created_at, synced_at, created_at,
                -- 市场卡片的价格语义（088）：上架意图里的计费方式与单价。
                -- 没有上架记录时为 NULL —— 前端据此不渲染「按次 / Free」这类无依据标签。
                (SELECT l.pricing_type FROM agent_listings l
                  WHERE l.chain = agents.chain AND l.agent_id = agents.id) AS pricing_type,
                (SELECT l.price_usd_cents FROM agent_listings l
                  WHERE l.chain = agents.chain AND l.agent_id = agents.id) AS price_usd_cents,
                (SELECT l.price_wei FROM agent_listings l
                  WHERE l.chain = agents.chain AND l.agent_id = agents.id) AS price_wei
         FROM agents
         ${whereSql}
         ORDER BY ${orderSql}
         LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
        [...params, pageSize, (page - 1) * pageSize]
      ),
    ])

    const count = await pool.query(`SELECT COUNT(*) AS total FROM agents ${whereSql}`, params)
    const total = parseInt(count.rows[0]?.total ?? '0', 10)

    // 066：声誉三态（一次批量索引查询；无观测的 agent 为 unobserved，前端不显示 0 分）。
    const reputations = await agentReputationPort().listAgentReputations(
      rows.map((r: any) => ({ chain: String(r.chain), agentId: Number(r.id) }))
    )

    res.json({
      agents: rows.map((r: any) => ({
        ...r,
        reputation: reputations.get(`${r.chain}:${r.id}`) ?? null,
      })),
      total,
      page,
      pageSize,
    })
  } catch (err: any) {
    console.error('[agents] list error:', err.message)
    res.status(500).json({ error: 'Failed to fetch agents' })
  }
})

// ── Count agents ────────────────────────────────────────────────────────────

router.get('/count', async (req: Request, res: Response) => {
  try {
    const pool = getPool()
    const chain = resolveChainParam(req.query.chain, '')
    const visibilityWhere = MARKET_LIST_VISIBILITY_SQL
    const whereParts: string[] = [visibilityWhere]
    const chainParams: unknown[] = []
    if (chain) {
      chainParams.push(chain)
      whereParts.push(`chain = $${chainParams.length}`)
    }
    const whereSql = `WHERE ${whereParts.join(' AND ')}`
    const { rows } = await pool.query(
      `SELECT
         COUNT(*) AS total,
         COUNT(*) FILTER (WHERE is_active) AS active
       FROM agents ${whereSql}`,
      chainParams
    )
    // Category counts are derived from the dedicated `category` column
    // (application category written at publish / indexed from chain).
    const { rows: catRows } = await pool.query(
      `SELECT category, COUNT(*) AS cnt
       FROM agents ${whereSql}
       GROUP BY category
       ORDER BY cnt DESC`,
      chainParams
    )
    const byCategory: Record<string, number> = {}
    for (const r of catRows) {
      byCategory[r.category] = Number(r.cnt)
    }

    res.json({
      total: parseInt(rows[0]?.total ?? '0', 10),
      active: parseInt(rows[0]?.active ?? '0', 10),
      byCategory,
    })
  } catch (err: any) {
    console.error('[agents] count error:', err.message)
    res.status(500).json({ error: 'Failed to count agents' })
  }
})

// ── Agent subscription stats ────────────────────────────────────────────────
// Aggregates the event-indexed chain_subscriptions table (SubscriptionCreated / Cancelled
// / Expired events synced by the indexer). The v2 SubscriptionManager contract
// has no "subscriptions by agent" view, so this table is the only per-agent
// aggregate. Revenue/MRR = sum of amountPaid; trial refunds are not tracked
// here, so totals are an upper bound on creator revenue.

router.get('/:id/stats', async (req: Request, res: Response) => {
  try {
    const pool = getPool()
    const id = parseInt(req.params.id, 10)
    if (!Number.isFinite(id)) {
      return res.status(400).json({ error: 'Invalid agent id' })
    }
    // 多链：默认 内部测试链；BSC agent 的统计按 (chain, agent_id) 聚合。
    const chain = resolveChainParam(req.query.chain, 'bsc')
    const { rows } = await pool.query(
      `SELECT
         COUNT(*) AS total,
         COUNT(*) FILTER (WHERE status = 1) AS active,
         COALESCE(SUM(amount_wei::numeric) FILTER (WHERE status != 0), 0) AS revenue,
         COALESCE(SUM(amount_wei::numeric) FILTER (WHERE status = 1 AND period = 'month'), 0) AS mrr
       FROM chain_subscriptions WHERE agent_id = $1 AND chain = $2`,
      [id, chain]
    )
    const r = rows[0] ?? {}
    res.json({
      agentId: id,
      chain,
      totalSubscriptions: Number(r.total ?? 0),
      activeSubscriptions: Number(r.active ?? 0),
      // Decimal strings so the frontend can parse them with BigInt losslessly.
      totalRevenue: String(r.revenue ?? 0),
      monthlyRecurringRevenue: String(r.mrr ?? 0),
    })
  } catch (err: any) {
    console.error('[agents] stats error:', err.message)
    res.status(500).json({ error: 'Failed to fetch agent stats' })
  }
})

// ── Single agent detail ─────────────────────────────────────────────────────

router.get('/:id', async (req: Request, res: Response) => {
  try {
    const pool = getPool()
    const id = parseInt(req.params.id, 10)
    if (!Number.isFinite(id)) {
      return res.status(400).json({ error: 'Invalid agent id' })
    }
    // 多链：显式 chain 参数（central/bsc/ethereum/base）精确命中；缺省时跨链查找，按
    // CHAIN_PRIORITY 取首个命中（central → bsc → ethereum → base）。
    // 历史缺省只查单条链/central ⇒ conversation-service 取上下文（agentId 模式
    // 不带 chain）时，其他链的 agent 一律 404。优先序把 central 放在最前，
    // 与旧行为一致 ⇒ 同 ID 冲突时 central 结果不变（向后兼容）。
    const chain = resolveChainParam(req.query.chain, '')
    // 前端详情页显式请求游客可用性；conversation-service 取上下文时不带该参数，
    // 避免每次 Agent 运行都多一次 BYOK 查询。
    const withGuestCall = parseBool(req.query.with_guest_call)
    const { rows } = await pool.query(
      chain
        ? `SELECT chain, id, owner, name, description, tags, capabilities, skills, is_active,
                  use_platform_llm, source, agent_created_at, token_uri, metadata_json, synced_at,
                  created_at, updated_at
           FROM agents WHERE id = $1 AND chain = $2 AND ${MARKET_VISIBILITY_SQL}
           LIMIT 1`
        : `SELECT chain, id, owner, name, description, tags, capabilities, skills, is_active,
                  use_platform_llm, source, agent_created_at, token_uri, metadata_json, synced_at,
                  created_at, updated_at
           FROM agents WHERE id = $1 AND ${MARKET_VISIBILITY_SQL}
           ORDER BY array_position($2::text[], chain) NULLS LAST, chain
           LIMIT 1`,
      chain ? [id, chain] : [id, CHAIN_PRIORITY]
    )

    if (rows.length === 0) {
      return res.status(404).json({ error: 'Agent not found' })
    }
    const agentChain: string = rows[0].chain

    // 中心化 Agent：订阅计划来自 central_plans（同一响应结构，前端订阅流程无感）；
    // 链上 Agent：计划来自事件索引的 subscription_plans 表（按链隔离）。
    let subscriptionPlans: Array<Record<string, unknown>> = []
    if (rows[0].source === 'central') {
      const { rows: centralRows } = await pool.query(
        `SELECT id, price_wei, period, active
         FROM central_plans WHERE agent_id = $1 AND active = true
         ORDER BY id ASC`,
        [id]
      )
      subscriptionPlans = centralRows.map((p) => ({
        planId: Number(p.id),
        price: String(p.price_wei),          // wei, decimal string (avoids JS precision loss)
        period: p.period,
        payToken: 'native',
        isActive: p.active,
        trialDays: 0,
        creator: rows[0].owner,
      }))
    } else {
      // On-chain subscription plans maintained by the event-driven plans indexer.
      const { rows: planRows } = await pool.query(
        `SELECT plan_id, agent_id, creator, name, description, plan_type, price,
                usage_price, period, pay_token, trial_days, max_usage,
                total_usage_limit, platform_fee_bps, active
         FROM subscription_plans WHERE agent_id = $1 AND chain = $2 AND active = true
         ORDER BY plan_id ASC`,
        [id, agentChain]
      )
      subscriptionPlans = planRows.map((p) => ({
        planId: Number(p.plan_id),
        name: p.name ?? null,
        description: p.description ?? null,
        planType: Number(p.plan_type ?? 0),
        price: p.price,                    // wei, decimal string (avoids JS precision loss)
        usagePrice: p.usage_price ?? '0',
        period: p.period,
        // pay_token = address(0) 表示原生币：对外统一成 'native'（与 central 路径同形），
        // 否则同一概念在响应里出现「地址 / 字面量」两种表示，客户端判定易错。
        payToken:
          String(p.pay_token ?? '').toLowerCase() === ZERO_ADDRESS ? 'native' : p.pay_token,
        isActive: p.active,
        trialDays: Number(p.trial_days),
        maxUsage: p.max_usage ?? '0',
        totalUsageLimit: p.total_usage_limit ?? '0',
        platformFeeBps: Number(p.platform_fee_bps ?? 0),
        creator: p.creator,
      }))
    }

    // 081：计划定价以美元为权威值。一次查回该 Agent 全部计划的美元价并回填，
    // 前端优先展示美元；null 表示尚未按美元定价（法币下单时按汇率折算）。
    const usdPrices = await listPlanUsdCents(agentChain, id)
    subscriptionPlans = subscriptionPlans.map((p) => ({
      ...p,
      priceUsdCents: usdPrices.get(Number(p.planId)) ?? null,
    }))

    // 064：AgentSpec 快照 + 可调用端点（护照页 / 前端一次性取全）。
    // 066：声誉三态（unobserved 时前端显示「暂无数据」，不显示 0 分）。
    // 082：上架定价（按次单价 = 美元美分），详情页 Hero / 定价区据此展示。
    const [spec, endpoints, reputation, listing] = await Promise.all([
      getAgentSpec(agentChain, id),
      listAgentEndpoints(agentChain, id),
      agentReputationPort().getAgentReputation(agentChain, id),
      pool.query(
        `SELECT pricing_type, price_usd_cents FROM agent_listings
          WHERE chain = $1 AND agent_id = $2 LIMIT 1`,
        [agentChain, id],
      ).then((r) => r.rows[0] ?? null),
    ])

    // 游客可调用 = 开发者默认 BYOK 密钥，**或**已开启平台模型兜底（P6）。
    // 后者同样能执行游客 / x402 调用（token 计入 owner 租户），因此不能只看 BYOK，
    // 否则开了兜底的 Agent 详情页仍会误报「游客不可调用」。
    const guestCallAvailable = withGuestCall
      ? Boolean(rows[0].use_platform_llm) || (await agentOwnerLlmPort().hasDefaultLlmKey(rows[0].owner))
      : undefined

    res.json({
      ...rows[0],
      subscriptionPlans,
      spec,
      endpoints,
      reputation,
      pricing_type: listing?.pricing_type ?? null,
      price_usd_cents: listing?.price_usd_cents === null || listing?.price_usd_cents === undefined
        ? null
        : Number(listing.price_usd_cents),
      ...(guestCallAvailable === undefined ? {} : { guest_call_available: guestCallAvailable }),
    })
  } catch (err: any) {
    console.error('[agents] detail error:', err.message)
    res.status(500).json({ error: 'Failed to fetch agent' })
  }
})

export default router
