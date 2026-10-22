// ---------------------------------------------------------------------------
// Actora Gateway — Agent Listing API (P2.3)
// ---------------------------------------------------------------------------
// PUT    /:chain/:agentId         提交 / 更新上架（强制探活）
// DELETE /:chain/:agentId         下架（status='delisted'）
// GET    /:chain/:agentId         公开读取上架状态
// POST   /:chain/:agentId/probe   手动重探（受 24h retry_after 限制，?force=true 可跳过）
//
// 前置（强制）：
//   1) platform_agents.source='claimed'（必须先认领）；
//   2) 链上 ownerOf == 当前登录钱包；
//   3) getAgentWallet == ownerOf（口径 #11，否则 409 WALLET_NOT_BOUND）。
// 探活失败 → status='failed' + retry_after=+24h，24h 内重试返回 429。
// ---------------------------------------------------------------------------

import { Router, Request, Response } from 'express'
import { getPool } from '../lib/db'
import { apiKeyAuth, authMiddleware } from '../middleware/auth'
import { parseAgentChain, parseAgentId, readAgentOwner, readAgentWallet } from '../services/agent-chain'
import { checkEndpointSafety, probeListing, type ProbeProtocol, type ProbeResult } from '../services/agent-listing-probe'

const router = Router()

const RETRY_AFTER_MS = 24 * 60 * 60 * 1000
const PROTOCOLS: ProbeProtocol[] = ['a2a', 'mcp']
const VISIBILITIES = ['public', 'unlisted']
const PRICING_TYPES = ['subscription', 'per_call', 'free']

function fail(res: Response, status: number, code: string, message: string, extra?: Record<string, unknown>): void {
  res.status(status).json({ error: code, message, ...(extra ?? {}) })
}

/** 认证上下文：优先 req.user（若上游注入了），否则用 authMiddleware 的 req.tenant。 */
function requester(req: Request): { address: string | null; tenantId: string | null } {
  const user = (req as any).user
  const tenant = (req as any).tenant
  const rawAddress = user?.address ?? user?.walletAddress ?? tenant?.walletAddress ?? ''
  return {
    address: rawAddress ? String(rawAddress).toLowerCase() : null,
    tenantId: user?.tenantId ?? tenant?.id ?? null,
  }
}

type OwnerGate =
  | { ok: true; address: string }
  | { ok: false; status: number; code: string; message: string }

/**
 * 上架 / 下架 / 重探共用的权限闸门：
 *   - platform_agents.source 必须为 'claimed'；
 *   - 登录钱包必须有 address；
 *   - 链上 ownerOf 必须等于登录地址。
 */
async function authorizeOwner(req: Request, chain: string, agentId: number): Promise<OwnerGate> {
  const pool = getPool()
  const { rows } = await pool.query(
    `SELECT source FROM platform_agents WHERE chain = $1 AND agent_id = $2 LIMIT 1`,
    [chain, agentId],
  )
  if (!rows[0] || rows[0].source !== 'claimed') {
    return { ok: false, status: 403, code: 'NOT_CLAIMED', message: '该 agent 尚未认领，不能上架' }
  }

  const { address } = requester(req)
  if (!address) {
    return { ok: false, status: 403, code: 'NO_WALLET', message: '当前登录态没有钱包地址' }
  }

  const onchainOwner = await readAgentOwner(chain as any, BigInt(agentId))
  if (!onchainOwner || onchainOwner.toLowerCase() !== address) {
    return { ok: false, status: 403, code: 'NOT_OWNER', message: '链上 owner 与当前登录钱包不一致' }
  }
  return { ok: true, address }
}

/** 上架字段校验；返回归一化结果或错误信息。 */
function normalizeListingInput(body: any): {
  ok: boolean
  error?: string
  endpoint?: string
  protocol?: ProbeProtocol
  tags?: string[]
  visibility?: string
  pricingType?: string | null
  priceWei?: string | null
} {
  const endpoint = typeof body.endpoint === 'string' ? body.endpoint.trim() : ''
  const unsafe = checkEndpointSafety(endpoint)
  if (unsafe) return { ok: false, error: unsafe }

  const protocol = (body.protocol ?? 'a2a') as ProbeProtocol
  if (!PROTOCOLS.includes(protocol)) {
    return { ok: false, error: 'protocol 必须是 a2a / mcp' }
  }

  const rawTags = body.tags ?? []
  if (!Array.isArray(rawTags) || rawTags.length > 10 || rawTags.some((t) => typeof t !== 'string')) {
    return { ok: false, error: 'tags 必须是最多 10 个字符串的数组' }
  }
  const tags = rawTags.map((t: string) => t.trim()).filter(Boolean)
  if (tags.some((t: string) => t.length > 64)) {
    return { ok: false, error: '单个 tag 不能超过 64 字符' }
  }

  const visibility = String(body.visibility ?? 'public')
  if (!VISIBILITIES.includes(visibility)) {
    return { ok: false, error: 'visibility 必须是 public / unlisted' }
  }

  let pricingType: string | null = null
  if (body.pricingType !== undefined && body.pricingType !== null && body.pricingType !== '') {
    pricingType = String(body.pricingType)
    if (!PRICING_TYPES.includes(pricingType)) {
      return { ok: false, error: 'pricingType 必须是 subscription / per_call / free' }
    }
  }

  let priceWei: string | null = null
  const rawPrice = body.priceWei
  if (rawPrice !== undefined && rawPrice !== null && rawPrice !== '') {
    if (typeof rawPrice === 'number' && Number.isSafeInteger(rawPrice) && rawPrice >= 0) {
      priceWei = String(rawPrice)
    } else if (typeof rawPrice === 'string' && /^\d+$/.test(rawPrice.trim())) {
      priceWei = rawPrice.trim()
    } else {
      return { ok: false, error: 'priceWei 必须是纯十进制整数串' }
    }
  }

  return { ok: true, endpoint, protocol, tags, visibility, pricingType, priceWei }
}

// ── PUT /:chain/:agentId ────────────────────────────────────────────────────

router.put('/:chain/:agentId', apiKeyAuth, authMiddleware, async (req: Request, res: Response) => {
  try {
    const chain = parseAgentChain(req.params.chain)
    if (!chain) return fail(res, 400, 'INVALID_CHAIN', 'chain 必须是 bsc / ethereum / base')
    const agentId = parseAgentId(req.params.agentId)
    if (agentId === null) return fail(res, 400, 'INVALID_AGENT_ID', 'agentId 必须是正整数')

    const input = normalizeListingInput(req.body ?? {})
    if (!input.ok) return fail(res, 400, 'INVALID_LISTING', input.error!)

    const gate = await authorizeOwner(req, chain, agentId)
    if (!gate.ok) return fail(res, gate.status, gate.code, gate.message)

    // 口径 #11：agentWallet 必须已绑定到 owner，否则不允许上架。
    const wallet = await readAgentWallet(chain, BigInt(agentId))
    if (!wallet || wallet.toLowerCase() !== gate.address) {
      return fail(res, 409, 'WALLET_NOT_BOUND', 'agentWallet 未绑定到 owner，请先完成钱包重绑')
    }

    const pool = getPool()

    // 24h 重试冷却：失败记录未到期前不允许再次提交探活。
    const existing = await pool.query(
      `SELECT status, retry_after FROM agent_listings WHERE chain = $1 AND agent_id = $2 LIMIT 1`,
      [chain, agentId],
    )
    const prev = existing.rows[0]
    if (prev?.status === 'failed' && prev.retry_after && new Date(prev.retry_after).getTime() > Date.now()) {
      return fail(res, 429, 'RETRY_TOO_SOON', '探活失败后 24h 内不能重试', {
        retryAfter: new Date(prev.retry_after).toISOString(),
      })
    }

    const probe: ProbeResult = await probeListing(input.endpoint!, input.protocol!)
    const now = Date.now()
    const retryAfterDate = probe.ok ? null : new Date(now + RETRY_AFTER_MS)
    const status = probe.ok ? 'live' : 'failed'

    const { rows } = await pool.query(
      `INSERT INTO agent_listings
         (chain, agent_id, endpoint, protocol, tags, pricing_type, price_wei, visibility,
          status, probe_result, probed_at, retry_after, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, NOW(), $11, NOW())
       ON CONFLICT (chain, agent_id) DO UPDATE
         SET endpoint = EXCLUDED.endpoint,
             protocol = EXCLUDED.protocol,
             tags = EXCLUDED.tags,
             pricing_type = EXCLUDED.pricing_type,
             price_wei = EXCLUDED.price_wei,
             visibility = EXCLUDED.visibility,
             status = EXCLUDED.status,
             probe_result = EXCLUDED.probe_result,
             probed_at = EXCLUDED.probed_at,
             retry_after = EXCLUDED.retry_after,
             updated_at = NOW()
       RETURNING *`,
      [
        chain,
        agentId,
        input.endpoint,
        input.protocol,
        input.tags,
        input.pricingType,
        input.priceWei,
        input.visibility,
        status,
        JSON.stringify(probe),
        retryAfterDate,
      ],
    )

    if (!probe.ok) {
      return fail(res, 422, 'PROBE_FAILED', '探活失败，暂不可上架', {
        probe,
        retryAfter: retryAfterDate?.toISOString() ?? null,
      })
    }

    res.json({ ok: true, listing: rows[0] })
  } catch (err: any) {
    console.error('[agent-listings] put error:', err?.message)
    fail(res, 500, 'INTERNAL', '上架失败')
  }
})

// ── DELETE /:chain/:agentId ─────────────────────────────────────────────────

router.delete('/:chain/:agentId', apiKeyAuth, authMiddleware, async (req: Request, res: Response) => {
  try {
    const chain = parseAgentChain(req.params.chain)
    if (!chain) return fail(res, 400, 'INVALID_CHAIN', 'chain 必须是 bsc / ethereum / base')
    const agentId = parseAgentId(req.params.agentId)
    if (agentId === null) return fail(res, 400, 'INVALID_AGENT_ID', 'agentId 必须是正整数')

    const gate = await authorizeOwner(req, chain, agentId)
    if (!gate.ok) return fail(res, gate.status, gate.code, gate.message)

    const { rowCount } = await getPool().query(
      `UPDATE agent_listings SET status = 'delisted', updated_at = NOW()
        WHERE chain = $1 AND agent_id = $2`,
      [chain, agentId],
    )
    if (!rowCount) return fail(res, 404, 'LISTING_NOT_FOUND', '上架记录不存在')

    res.json({ ok: true })
  } catch (err: any) {
    console.error('[agent-listings] delete error:', err?.message)
    fail(res, 500, 'INTERNAL', '下架失败')
  }
})

// ── GET /:chain/:agentId（公开） ────────────────────────────────────────────

router.get('/:chain/:agentId', async (req: Request, res: Response) => {
  try {
    const chain = parseAgentChain(req.params.chain)
    if (!chain) return fail(res, 400, 'INVALID_CHAIN', 'chain 必须是 bsc / ethereum / base')
    const agentId = parseAgentId(req.params.agentId)
    if (agentId === null) return fail(res, 400, 'INVALID_AGENT_ID', 'agentId 必须是正整数')

    const { rows } = await getPool().query(
      `SELECT chain, agent_id, endpoint, protocol, tags, pricing_type, price_wei, visibility,
              status, probe_result, probed_at, retry_after, created_at, updated_at
         FROM agent_listings
        WHERE chain = $1 AND agent_id = $2
        LIMIT 1`,
      [chain, agentId],
    )
    if (rows.length === 0) return fail(res, 404, 'LISTING_NOT_FOUND', '上架记录不存在')

    res.json(rows[0])
  } catch (err: any) {
    console.error('[agent-listings] get error:', err?.message)
    fail(res, 500, 'INTERNAL', '查询上架状态失败')
  }
})

// ── POST /:chain/:agentId/probe ─────────────────────────────────────────────

router.post('/:chain/:agentId/probe', apiKeyAuth, authMiddleware, async (req: Request, res: Response) => {
  try {
    const chain = parseAgentChain(req.params.chain)
    if (!chain) return fail(res, 400, 'INVALID_CHAIN', 'chain 必须是 bsc / ethereum / base')
    const agentId = parseAgentId(req.params.agentId)
    if (agentId === null) return fail(res, 400, 'INVALID_AGENT_ID', 'agentId 必须是正整数')

    const gate = await authorizeOwner(req, chain, agentId)
    if (!gate.ok) return fail(res, gate.status, gate.code, gate.message)

    const pool = getPool()
    const existing = await pool.query(
      `SELECT endpoint, protocol, status, retry_after FROM agent_listings
        WHERE chain = $1 AND agent_id = $2 LIMIT 1`,
      [chain, agentId],
    )
    const listing = existing.rows[0]
    if (!listing) return fail(res, 404, 'LISTING_NOT_FOUND', '上架记录不存在')

    const force = String(req.query.force ?? '').toLowerCase() === 'true'
    if (
      !force &&
      listing.status === 'failed' &&
      listing.retry_after &&
      new Date(listing.retry_after).getTime() > Date.now()
    ) {
      return fail(res, 429, 'RETRY_TOO_SOON', '探活失败后 24h 内不能重试', {
        retryAfter: new Date(listing.retry_after).toISOString(),
      })
    }

    const protocol = listing.protocol as ProbeProtocol
    const probe = await probeListing(String(listing.endpoint), protocol)
    const retryAfterDate = probe.ok ? null : new Date(Date.now() + RETRY_AFTER_MS)
    const status = probe.ok ? 'live' : 'failed'

    const { rows } = await pool.query(
      `UPDATE agent_listings
          SET status = $3, probe_result = $4, probed_at = NOW(), retry_after = $5, updated_at = NOW()
        WHERE chain = $1 AND agent_id = $2
        RETURNING *`,
      [chain, agentId, status, JSON.stringify(probe), retryAfterDate],
    )

    if (!probe.ok) {
      return fail(res, 422, 'PROBE_FAILED', '探活失败', {
        probe,
        retryAfter: retryAfterDate?.toISOString() ?? null,
      })
    }

    res.json({ ok: true, listing: rows[0] })
  } catch (err: any) {
    console.error('[agent-listings] probe error:', err?.message)
    fail(res, 500, 'INTERNAL', '重新探活失败')
  }
})

export default router
