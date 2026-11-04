// ---------------------------------------------------------------------------
// Actora Gateway — 中心化 Agent 注册与市场管理（C-6）
// ---------------------------------------------------------------------------
// 挂载于 /api/v1/agents/central（apiKeyAuth + authMiddleware，接受注册用户
// access_token JWT 或租户 X-Api-Key）。让用户选择「不发布在链上」——Agent 直接
// 写入 agents 表（source='central'，负 ID 与链上正 ID 永不相撞），对话/编排走与
// 链上 Agent 完全相同的执行与访问链路。
//
//   POST   /                        — 创建中心化 Agent（owner = JWT 钱包）
//   GET    /mine                    — 我的中心化 Agent 列表（管理页）
//   PATCH  /:id                     — 更新自己的中心化 Agent（可重新上架）
//   DELETE /:id                     — 下架（is_active=false）
//   POST   /:id/plans               — 添加订阅计划（x402 周期订阅的价格/周期）
//   DELETE /:id/plans/:planId       — 停用订阅计划
//
// 订阅无感：中心化计划映射为与链上 subscription_plans 相同的响应结构，前端订阅
// 按钮复用现有 x402 付费通道；订阅写入 fiat_subscriptions 后 resolveAccess 自动
// 放行（对话/会话/任务/MCP 全部无需改动）。
// ---------------------------------------------------------------------------

import { Router, Request, Response } from 'express'
import { getPool } from '../lib/db'
import { config } from '../config'
import { syncAgentSpecFromAgent } from '../services/agent-spec'
import { isValidUsdCents, MAX_USD_CENTS, setPlanUsdCents, usdCentsToWei } from '../services/plan-usd-prices'

const router = Router()

const MAX_NAME_LEN = 200
const MAX_DESC_LEN = 5000
const MAX_CATEGORY_LEN = 50
const MAX_ARRAY_LEN = 20
const MAX_IMAGE_LEN = 500

const PERIODS = new Set(['day', 'week', 'month', 'year'])

/** 输入清洗：只返回「已提供」的合法字段（PATCH 未提供的字段保持原值）。 */
function sanitizeAgentInput(body: any, res: Response): {
  name?: string
  description?: string
  tags?: string[]
  capabilities?: string[]
  skills?: string[]
  category?: string
  image?: string
} | null {
  const out: {
    name?: string
    description?: string
    tags?: string[]
    capabilities?: string[]
    skills?: string[]
    category?: string
    image?: string
  } = {}

  if (body?.name !== undefined) {
    const name = typeof body.name === 'string' ? body.name.trim() : ''
    if (!name || name.length > MAX_NAME_LEN) {
      res.status(400).json({ error: `name is required (max ${MAX_NAME_LEN} chars)` })
      return null
    }
    out.name = name
  }
  if (body?.description !== undefined) {
    const description = typeof body.description === 'string' ? body.description.trim() : ''
    if (description.length > MAX_DESC_LEN) {
      res.status(400).json({ error: `description too long (max ${MAX_DESC_LEN} chars)` })
      return null
    }
    out.description = description
  }
  if (body?.category !== undefined) {
    const category = typeof body.category === 'string' ? body.category.trim().toLowerCase() : ''
    if (category.length > MAX_CATEGORY_LEN) {
      res.status(400).json({ error: `category too long (max ${MAX_CATEGORY_LEN} chars)` })
      return null
    }
    out.category = category || 'other'
  }
  if (body?.image !== undefined) {
    const image = typeof body.image === 'string' ? body.image.trim() : ''
    if (image.length > MAX_IMAGE_LEN) {
      res.status(400).json({ error: `image URL too long (max ${MAX_IMAGE_LEN} chars)` })
      return null
    }
    out.image = image || undefined
  }

  const toStrArray = (v: unknown): string[] | null => {
    if (v === undefined || v === null) return []
    if (!Array.isArray(v)) return null
    const arr = v.map((x) => String(x).trim()).filter(Boolean).slice(0, MAX_ARRAY_LEN)
    return arr
  }
  if (body?.tags !== undefined) {
    const tags = toStrArray(body.tags)
    if (tags === null) {
      res.status(400).json({ error: 'tags must be an array' })
      return null
    }
    out.tags = tags
  }
  if (body?.capabilities !== undefined) {
    const capabilities = toStrArray(body.capabilities)
    if (capabilities === null) {
      res.status(400).json({ error: 'capabilities must be an array' })
      return null
    }
    out.capabilities = capabilities
  }
  if (body?.skills !== undefined) {
    const skills = toStrArray(body.skills)
    if (skills === null) {
      res.status(400).json({ error: 'skills must be an array' })
      return null
    }
    out.skills = skills
  }
  return out
}

/** 归属门卫：未认证 → 401；非自有/非中心化 Agent → 403/404。返回 false 时已写响应。 */
async function ensureOwnCentralAgent(req: Request, res: Response, agentId: number): Promise<boolean> {
  const tenant = req.tenant
  if (!tenant) {
    res.status(401).json({ error: 'Authentication required' })
    return false
  }
  if (!Number.isInteger(agentId) || agentId >= 0) {
    res.status(400).json({ error: 'Invalid central agent id (must be negative)' })
    return false
  }
  const { rows } = await getPool().query(
    `SELECT 1 FROM agents WHERE id = $1 AND source = 'central' AND LOWER(owner) = LOWER($2)`,
    [agentId, tenant.walletAddress]
  )
  if (!rows.length) {
    res.status(404).json({ error: 'Central agent not found' })
    return false
  }
  return true
}

// POST /api/v1/agents/central — 创建中心化 Agent（不发布在链上）
router.post('/', async (req: Request, res: Response) => {
  try {
    const tenant = req.tenant
    if (!tenant) {
      res.status(401).json({ error: 'Authentication required' })
      return
    }
    const input = sanitizeAgentInput(req.body, res)
    if (!input) return
    if (!input.name) {
      res.status(400).json({ error: 'name is required' })
      return
    }

    // T6 托管套餐：按档位限制「在架」中心化 Agent 数量（下架的不占额度）。
    // 未订阅套餐（maxAgents = 0）按 Free 档兜底。
    const limit = tenant.maxAgents > 0 ? tenant.maxAgents : 1
    const { rows: countRows } = await getPool().query(
      `SELECT COUNT(*)::int AS used FROM agents
        WHERE source = 'central' AND LOWER(owner) = LOWER($1) AND is_active = true`,
      [tenant.walletAddress]
    )
    const used = Number(countRows[0]?.used ?? 0)
    if (used >= limit) {
      res.status(403).json({
        error: 'AGENT_LIMIT_REACHED',
        message: `Hosted agent limit reached (${tenant.planSlug || 'free'} plan allows ${limit}). Upgrade your plan to host more agents.`,
        plan: tenant.planSlug || 'free',
        limit,
        used,
      })
      return
    }

    // chain 必须显式写 'central'：035 起 central_plans 外键为 (chain, agent_id)
    // 且其 chain 默认 'central'；若此处落库成 agents.chain 的默认值（'bsc'），
    // 紧随其后的 central_plans INSERT 必因复合外键指向不存在的行而失败。
    const { rows } = await getPool().query(
      `INSERT INTO agents (chain, id, owner, name, description, tags, capabilities, skills, category, is_active, source, agent_created_at, created_at, updated_at)
       VALUES ('central', -NEXTVAL('agents_id_seq'), $1, $2, $3, $4, $5, $6, $7, true, 'central',
               EXTRACT(EPOCH FROM NOW())::bigint, NOW(), NOW())
       RETURNING id, owner, name, description, tags, capabilities, skills, category, is_active, source, created_at`,
      [tenant.walletAddress, input.name, input.description ?? '', input.tags ?? [], input.capabilities ?? [], input.skills ?? [], input.category ?? 'other']
    )
    const agent = rows[0]
    // 默认提供一个周期订阅计划，作者可在管理页调整/停用。
    if (agent) {
      await getPool().query(
        `INSERT INTO central_plans (agent_id, price_wei, period)
         VALUES ($1, $2, 'month')
         ON CONFLICT DO NOTHING`,
        [agent.id, '1000000000000000000'] // 默认 1 内部测试币/月
      )
      // 064：自营 agent（负 ID）同样要落一份 AgentSpec，护照/发布/声誉共用同一份描述。
      await syncAgentSpecFromAgent('central', agent.id, tenant.walletAddress)
    }
    res.status(201).json({ agent: { ...agent, subscriptionPlans: [] } })
  } catch (err: any) {
    res.status(500).json({ error: err.message })
  }
})

// GET /api/v1/agents/central/mine — 我的中心化 Agent（管理页）
router.get('/mine', async (req: Request, res: Response) => {
  try {
    const tenant = req.tenant
    if (!tenant) {
      res.status(401).json({ error: 'Authentication required' })
      return
    }
    const { rows } = await getPool().query(
      `SELECT id, owner, name, description, tags, capabilities, skills, category, is_active, source, created_at
       FROM agents
       WHERE source = 'central' AND LOWER(owner) = LOWER($1)
       ORDER BY id DESC`,
      [tenant.walletAddress]
    )
    if (rows.length > 0) {
      const agentIds = rows.map((r: { id: number }) => r.id)
      // 附带订阅计划（一次查询，避免 N+1）
      const [{ rows: planRows }, { rows: usdRows }] = await Promise.all([
        getPool().query(
          `SELECT agent_id, id, price_wei, period, active
           FROM central_plans
           WHERE agent_id = ANY($1::int[]) AND active = true
           ORDER BY id ASC`,
          [agentIds]
        ),
        // 081：美元定价（权威价），一次查回所有计划的美元价。
        getPool().query(
          `SELECT agent_id, plan_id, price_usd_cents FROM plan_usd_prices
            WHERE chain = 'central' AND agent_id = ANY($1::int[])`,
          [agentIds]
        ),
      ])
      const usdByPlan = new Map<string, number>()
      for (const u of usdRows) usdByPlan.set(`${u.agent_id}:${u.plan_id}`, Number(u.price_usd_cents))
      const plansByAgent = new Map<number, Array<Record<string, unknown>>>()
      for (const p of planRows) {
        if (!plansByAgent.has(p.agent_id)) plansByAgent.set(p.agent_id, [])
        plansByAgent.get(p.agent_id)!.push({
          planId: Number(p.id),
          price: String(p.price_wei),
          priceUsdCents: usdByPlan.get(`${p.agent_id}:${p.id}`) ?? null,
          period: p.period,
          payToken: 'native',
          isActive: p.active,
          trialDays: 0,
          creator: tenant.walletAddress,
        })
      }
      for (const agent of rows) {
        agent.subscriptionPlans = plansByAgent.get(agent.id) ?? []
      }
    }
    res.json({ agents: rows })
  } catch (err: any) {
    res.status(500).json({ error: err.message })
  }
})

// PATCH /api/v1/agents/central/:id — 更新/重新上架自己的中心化 Agent
router.patch('/:id', async (req: Request, res: Response) => {
  try {
    const agentId = Number(req.params.id)
    if (!(await ensureOwnCentralAgent(req, res, agentId))) return
    const input = sanitizeAgentInput(req.body, res)
    if (!input) return
    const isActive = req.body?.isActive === undefined ? null : Boolean(req.body.isActive)

    // PATCH 语义：仅更新已提供的字段，未提供的保持原值。
    const set: string[] = []
    const params: unknown[] = [agentId]
    const add = (col: string, value: unknown) => {
      params.push(value)
      set.push(`${col} = $${params.length}`)
    }
    if (input.name !== undefined) add('name', input.name)
    if (input.description !== undefined) add('description', input.description)
    if (input.tags !== undefined) add('tags', input.tags)
    if (input.capabilities !== undefined) add('capabilities', input.capabilities)
    if (input.skills !== undefined) add('skills', input.skills)
    if (input.category !== undefined) add('category', input.category)
    if (isActive !== null) add('is_active', isActive)
    set.push('updated_at = NOW()')

    const { rows } = await getPool().query(
      `UPDATE agents
       SET ${set.join(', ')}
       WHERE id = $1
       RETURNING id, owner, name, description, tags, capabilities, skills, category, is_active, source, created_at`,
      params
    )
    // 064：描述变更后同步 AgentSpec 快照（origin='declared' 的不被覆盖）。
    await syncAgentSpecFromAgent('central', agentId, req.tenant!.walletAddress)
    res.json({ agent: rows[0] })
  } catch (err: any) {
    res.status(500).json({ error: err.message })
  }
})

// DELETE /api/v1/agents/central/:id — 下架（软删除，订阅访问随之失效）
router.delete('/:id', async (req: Request, res: Response) => {
  try {
    const agentId = Number(req.params.id)
    if (!(await ensureOwnCentralAgent(req, res, agentId))) return
    await getPool().query(
      `UPDATE agents SET is_active = false, updated_at = NOW() WHERE id = $1`,
      [agentId]
    )
    res.json({ success: true })
  } catch (err: any) {
    res.status(500).json({ error: err.message })
  }
})

// POST /api/v1/agents/central/:id/plans — 添加订阅计划
// 定价基准 = 美元：优先接受 `priceUsdCents`（美分整数），并据此重算内部 wei 价；
// 仍接受旧的 `priceWei`（历史客户端），但新代码应以美元定价。
router.post('/:id/plans', async (req: Request, res: Response) => {
  try {
    const agentId = Number(req.params.id)
    if (!(await ensureOwnCentralAgent(req, res, agentId))) return
    const { priceWei, priceUsdCents, period } = req.body || {}
    const p = String(period || 'month').toLowerCase()
    if (!PERIODS.has(p)) {
      res.status(400).json({ error: `period must be one of: ${[...PERIODS].join(', ')}` })
      return
    }
    const usdCents = priceUsdCents === undefined || priceUsdCents === null ? null : Number(priceUsdCents)
    if (usdCents !== null && !isValidUsdCents(usdCents)) {
      res.status(400).json({ error: `priceUsdCents 必须是 0 ~ ${MAX_USD_CENTS} 的整数（单位：美分）` })
      return
    }
    if (usdCents === null && (!priceWei || Number(priceWei) <= 0)) {
      res.status(400).json({ error: 'priceUsdCents (integer cents) or priceWei (positive integer string) is required' })
      return
    }

    // 美元定价时把内部 wei 价派生出来（x402 / AA 通道按 wei 收，必须同一口径）。
    let wei = String(priceWei)
    if (usdCents !== null) {
      const derived = usdCentsToWei(usdCents, config.fiatTokenUsdPrice)
      if (derived === null) {
        res.status(503).json({ error: 'FIAT_TOKEN_USD_PRICE 未配置，无法把美元价换算成内部计价单位' })
        return
      }
      wei = String(derived)
    }

    const { rows } = await getPool().query(
      `INSERT INTO central_plans (agent_id, price_wei, period, active)
       VALUES ($1, $2, $3, true)
       RETURNING id, agent_id, price_wei, period, active`,
      [agentId, wei, p]
    )
    if (usdCents !== null) {
      await setPlanUsdCents({
        chain: 'central',
        agentId,
        planId: Number(rows[0].id),
        priceUsdCents: usdCents,
        updatedBy: req.tenant?.walletAddress ?? null,
      })
    }
    res.status(201).json({ plan: { ...rows[0], price_usd_cents: usdCents } })
  } catch (err: any) {
    res.status(500).json({ error: err.message })
  }
})

// DELETE /api/v1/agents/central/:id/plans/:planId — 停用订阅计划
router.delete('/:id/plans/:planId', async (req: Request, res: Response) => {
  try {
    const agentId = Number(req.params.id)
    if (!(await ensureOwnCentralAgent(req, res, agentId))) return
    const planId = Number(req.params.planId)
    const { rows } = await getPool().query(
      `UPDATE central_plans SET active = false WHERE id = $1 AND agent_id = $2
       RETURNING id`,
      [planId, agentId]
    )
    if (!rows.length) {
      res.status(404).json({ error: 'Plan not found' })
      return
    }
    res.json({ success: true })
  } catch (err: any) {
    res.status(500).json({ error: err.message })
  }
})

export default router
