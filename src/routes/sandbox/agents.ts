import { Router, Request, Response } from 'express'
import { getPool } from '../../lib/db'
import { checkSandboxEndpoint } from '../../services/sandbox-probe'
import { insertSandboxAgent, mergeSandboxAgentState } from '../../domains/identity-market/services/agent-store'
import { SANDBOX_AGENT_LIMIT } from './limits'
import {
  MAX_ARRAY_LEN,
  MAX_CATEGORY_LEN,
  MAX_DESC_LEN,
  MAX_ITEM_LEN,
  MAX_NAME_LEN,
  readArray,
} from './validation'
import { computePreflight, requireSandbox } from './preflight'

const router = Router()

router.post('/agents', async (req: Request, res: Response) => {
  const tenant = req.tenant
  if (!tenant) {
    res.status(401).json({ error: 'UNAUTHORIZED' })
    return
  }

  const name = typeof req.body?.name === 'string' ? req.body.name.trim() : ''
  if (!name || name.length > MAX_NAME_LEN) {
    res.status(400).json({ error: 'INVALID_NAME', message: `name is required (max ${MAX_NAME_LEN} chars)` })
    return
  }

  const description = typeof req.body?.description === 'string' ? req.body.description.trim() : ''
  if (description.length > MAX_DESC_LEN) {
    res.status(400).json({ error: 'INVALID_DESCRIPTION', message: `description exceeds ${MAX_DESC_LEN} chars` })
    return
  }

  const category = typeof req.body?.category === 'string' ? req.body.category.trim() : ''
  if (category.length > MAX_CATEGORY_LEN) {
    res.status(400).json({ error: 'INVALID_CATEGORY', message: `category exceeds ${MAX_CATEGORY_LEN} chars` })
    return
  }

  const tags = readArray(req.body?.tags)
  const capabilities = readArray(req.body?.capabilities)
  const skills = readArray(req.body?.skills)
  if (tags === null || capabilities === null || skills === null) {
    res.status(400).json({
      error: 'INVALID_LIST',
      message: `arrays allow max ${MAX_ARRAY_LEN} strings of ${MAX_ITEM_LEN} chars`,
    })
    return
  }

  const endpoint = typeof req.body?.endpoint === 'string' ? req.body.endpoint.trim() : ''
  const safety = await checkSandboxEndpoint(endpoint)
  if (!safety.ok) {
    res.status(400).json({ error: 'ENDPOINT_BLOCKED', message: safety.detail })
    return
  }

  const pool = getPool()
  const { rows: countRows } = await pool.query(
    `SELECT COUNT(*)::int AS used FROM agents
      WHERE source = 'sandbox' AND LOWER(owner) = LOWER($1)
        AND is_active = true AND superseded_by IS NULL`,
    [tenant.walletAddress]
  )
  const used = Number(countRows[0]?.used ?? 0)
  if (used >= SANDBOX_AGENT_LIMIT) {
    res.status(403).json({
      error: 'SANDBOX_LIMIT_REACHED',
      message: `Sandbox agent limit reached (${SANDBOX_AGENT_LIMIT})`,
      limit: SANDBOX_AGENT_LIMIT,
      used,
    })
    return
  }

  const sandboxState = { endpoint, protocol: 'mcp' }
  const agent = await insertSandboxAgent({
    owner: tenant.walletAddress,
    name,
    description,
    tags: tags ?? [],
    capabilities: capabilities ?? [],
    skills: skills ?? [],
    category: category || 'other',
    sandboxState,
  })
  res.status(201).json({
    agent: {
      id: agent.id,
      name: agent.name,
      description: agent.description,
      category: agent.category,
      endpoint,
      protocol: 'mcp',
      status: 'sandbox',
      created_at: agent.created_at,
    },
    probe: null,
  })
})

// ── 列表（M2）───────────────────────────────────────────────────────────────

router.get('/agents', async (req: Request, res: Response) => {
  const tenant = req.tenant
  if (!tenant) {
    res.status(401).json({ error: 'UNAUTHORIZED' })
    return
  }

  // 已上线的沙盒行（superseded_by 非空、is_active=false）也要列出来：
  // 开发者需要看到「哪个沙盒变成了哪个 Agent」，日志与自测记录都还挂在沙盒 ID 下。
  const { rows } = await getPool().query(
    `SELECT id, name, description, category, tags, capabilities, skills,
            sandbox_state, superseded_by, created_at
       FROM agents
      WHERE chain = 'sandbox' AND source = 'sandbox'
        AND LOWER(owner) = LOWER($1)
        AND (is_active = true OR superseded_by IS NOT NULL)
      ORDER BY id DESC`,
    [tenant.walletAddress]
  )

  res.json({
    limit: SANDBOX_AGENT_LIMIT,
    agents: rows.map((row) => ({
      id: row.id,
      name: row.name,
      description: row.description,
      category: row.category,
      tags: row.tags ?? [],
      capabilities: row.capabilities ?? [],
      skills: row.skills ?? [],
      endpoint: typeof row.sandbox_state?.endpoint === 'string' ? row.sandbox_state.endpoint : '',
      protocol: row.sandbox_state?.protocol ?? 'mcp',
      probe: row.sandbox_state?.probe ?? null,
      payoutAddress: typeof row.sandbox_state?.payoutAddress === 'string' ? row.sandbox_state.payoutAddress : null,
      priceUsdCents: Number.isInteger(row.sandbox_state?.priceUsdCents) ? row.sandbox_state.priceUsdCents : null,
      supersededBy: row.superseded_by ?? null,
      created_at: row.created_at,
    })),
  })
})

router.patch('/agents/:id', async (req: Request, res: Response) => {
  const agent = await requireSandbox(req, res)
  if (!agent) return

  const body = (req.body ?? {}) as Record<string, unknown>
  const patch: Record<string, unknown> = {}

  if ('payoutAddress' in body) {
    const raw = body.payoutAddress
    if (raw === null || raw === '') {
      patch.payoutAddress = null
    } else if (typeof raw === 'string' && /^0x[0-9a-fA-F]{40}$/.test(raw.trim())) {
      patch.payoutAddress = raw.trim()
    } else {
      res.status(400).json({ error: 'INVALID_PAYOUT_ADDRESS', message: 'payoutAddress must be a 0x-prefixed 20-byte address' })
      return
    }
  }

  if ('priceUsdCents' in body) {
    const raw = body.priceUsdCents
    if (raw === null) {
      patch.priceUsdCents = null
    } else if (Number.isInteger(raw) && (raw as number) > 0 && (raw as number) <= 1_000_000) {
      patch.priceUsdCents = raw
    } else {
      res.status(400).json({ error: 'INVALID_PRICE', message: 'priceUsdCents must be a positive integer (max 1000000)' })
      return
    }
  }

  if (Object.keys(patch).length === 0) {
    res.status(400).json({ error: 'NOTHING_TO_UPDATE', message: 'payoutAddress and/or priceUsdCents required' })
    return
  }

  await mergeSandboxAgentState(agent.id, patch)

  const sandboxState = { ...(agent.sandbox_state ?? {}), ...patch }
  const preflight = await computePreflight({ ...agent, sandbox_state: sandboxState })
  res.json({
    agentId: agent.id,
    payoutAddress: sandboxState.payoutAddress ?? null,
    priceUsdCents: sandboxState.priceUsdCents ?? null,
    ...preflight,
  })
})

export default router
