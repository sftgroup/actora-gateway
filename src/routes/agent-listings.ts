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
//
// 067 读路径：端点 / 协议 / 探活 / 冷却以 `agent_endpoints` 为准，标签以
// `agent_specs` 为准；`agent_listings` 只负责 visibility 与定价。
// 068：agent_listings 的 endpoint / protocol / tags / status / probe_* / retry_after
// 已删除 —— 端点与探活只有 agent_endpoints 一个事实源。
// ---------------------------------------------------------------------------

import { Router, Request, Response } from 'express'
import { getPool } from '../lib/db'
import { CHAIN_LABEL, parseListingAgentId, parseListingChain, type ListingChain } from '../lib/listing-id'
import { apiKeyAuth, authMiddleware } from '../middleware/auth'
import { readAgentOwner, readAgentWallet } from '../services/agent-chain'
import { probeListing, type ProbeProtocol, type ProbeResult } from '../services/agent-listing-probe'
import { checkEndpointSafety } from '../shared/url-safety'
import {
  declareAgentSpecTags,
  delistOtherAgentEndpoints,
  getAgentSpec,
  listAgentEndpoints,
  setAgentEndpointStatus,
  upsertAgentEndpoint,
  type AgentEndpoint,
} from '../services/agent-spec'
import { isValidPerCallUsdCents } from '../services/per-call-price'
import { tenantPayeePort } from '../shared/contracts'

const router = Router()

const RETRY_AFTER_MS = 24 * 60 * 60 * 1000
const PROTOCOLS: ProbeProtocol[] = ['a2a', 'mcp']
const VISIBILITIES = ['public', 'unlisted']
const PRICING_TYPES = ['subscription', 'per_call', 'free']

/**
 * 上架支持的链：三条链上市场 + `central`（平台库里 source='central' 的 Agent）。
 * 上架 / 定价 / 发布者收款回调共用同一套 ID 解析（见 lib/listing-id）。
 * 其它路由（认领 / 发现器）仍只认 bsc/ethereum/base，因此不改 parseAgentChain。
 */
export { CHAIN_LABEL, parseListingAgentId, parseListingChain }
export type { ListingChain }

/** 067：端点/探活的主来源（068 起不再有 listing 回落）。 */
function primaryEndpointOf(endpoints: AgentEndpoint[]): AgentEndpoint | null {
  return endpoints.find((e) => e.isPrimary) ?? endpoints[0] ?? null
}

/**
 * 068：对外视图。端点 / 协议 / 探活读 `agent_endpoints`，标签读 `agent_specs`，
 * `agent_listings` 只提供可见性与定价。响应形状与旧版一致（前端无需改动）。
 */
async function buildListingView(row: Record<string, any>): Promise<Record<string, unknown>> {
  const chain = String(row.chain)
  const agentId = Number(row.agent_id)
  const [endpoints, spec] = await Promise.all([
    listAgentEndpoints(chain, agentId),
    getAgentSpec(chain, agentId),
  ])
  const primary = primaryEndpointOf(endpoints)

  return {
    chain,
    agent_id: agentId,
    visibility: row.visibility ?? 'public',
    pricing_type: row.pricing_type ?? null,
    /** 按次单价（美元美分，权威值）；NULL = 不开放按次调用。 */
    price_usd_cents: row.price_usd_cents === undefined || row.price_usd_cents === null ? null : Number(row.price_usd_cents),
    /** 历史列（082 起不参与计费），保留供旧客户端兼容。 */
    price_wei: row.price_wei === undefined ? null : row.price_wei,
    // 开发者自备法币收款链接（BYO）：平台只展示跳转，不代收。
    payment_link_url: row.payment_link_url ?? null,
    // 回调密钥属于机密：公开视图只回显是否已配置，永不返回明文。
    payment_webhook_configured: Boolean(row.payment_webhook_secret),
    created_at: row.created_at ?? null,
    updated_at: row.updated_at ?? null,
    endpoint: primary?.url ?? '',
    protocol: primary?.kind ?? 'a2a',
    tags: spec?.tags ?? [],
    // 平台托管的中心化 Agent 没有外部端点，可用性由平台自身保证。
    status: primary?.status ?? (chain === 'central' ? 'platform' : 'pending'),
    probe_result: primary?.probeResult ?? null,
    probed_at: primary?.probedAt ?? null,
    retry_after: primary?.retryAfter ?? null,
  }
}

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

export type OwnerGate =
  | { ok: true; address: string; central: boolean }
  | { ok: false; status: number; code: string; message: string }

/**
 * 上架 / 下架 / 重探共用的权限闸门。
 *   链上（bsc/ethereum/base）：
 *     - platform_agents.source 必须为 'claimed'；
 *     - 链上 ownerOf 必须等于登录钱包。
 *   中心化（central）：
 *     - 没有代币所有权，归属以平台库 agents.owner 为准（source='central'）；
 *     - 软下架（is_active=false）的 Agent 不允许上架；
 *     - 不做任何链上读取，也不要求 agentWallet。
 */
export async function authorizeOwner(req: Request, chain: ListingChain, agentId: number): Promise<OwnerGate> {
  const pool = getPool()
  const { address } = requester(req)

  if (chain === 'central') {
    if (!address) {
      return { ok: false, status: 403, code: 'NO_WALLET', message: '当前登录态没有钱包地址' }
    }
    const { rows } = await pool.query(
      `SELECT owner, is_active FROM agents
        WHERE chain = 'central' AND id = $1 AND source = 'central' LIMIT 1`,
      [agentId],
    )
    const row = rows[0]
    if (!row) {
      return { ok: false, status: 404, code: 'AGENT_NOT_FOUND', message: '中心化 Agent 不存在' }
    }
    if (String(row.owner ?? '').toLowerCase() !== address) {
      return { ok: false, status: 403, code: 'NOT_OWNER', message: 'Agent 归属与当前登录钱包不一致' }
    }
    if (!row.is_active) {
      return { ok: false, status: 409, code: 'AGENT_INACTIVE', message: 'Agent 已停用，请先重新启用再上架' }
    }
    return { ok: true, address, central: true }
  }

  const { rows } = await pool.query(
    `SELECT source FROM platform_agents WHERE chain = $1 AND agent_id = $2 LIMIT 1`,
    [chain, agentId],
  )
  if (!rows[0] || rows[0].source !== 'claimed') {
    return { ok: false, status: 403, code: 'NOT_CLAIMED', message: '该 agent 尚未认领，不能上架' }
  }

  if (!address) {
    return { ok: false, status: 403, code: 'NO_WALLET', message: '当前登录态没有钱包地址' }
  }

  const onchainOwner = await readAgentOwner(chain, BigInt(agentId))
  if (!onchainOwner || onchainOwner.toLowerCase() !== address) {
    return { ok: false, status: 403, code: 'NOT_OWNER', message: '链上 owner 与当前登录钱包不一致' }
  }
  return { ok: true, address, central: false }
}

/** 上架字段校验；返回归一化结果或错误信息。 */
function normalizeListingInput(body: any, opts: { allowEmptyEndpoint?: boolean } = {}): {
  ok: boolean
  error?: string
  endpoint?: string
  protocol?: ProbeProtocol
  tags?: string[]
  visibility?: string
  pricingType?: string | null
  priceUsdCents?: number | null
  priceWei?: string | null
  paymentLinkUrl?: string | null
  /** undefined = 不修改；null = 清除；字符串 = 设置。 */
  paymentWebhookSecret?: string | null
} {
  const endpoint = typeof body.endpoint === 'string' ? body.endpoint.trim() : ''
  // 中心化 Agent 可以平台托管（没有外部服务 → 不填端点）；链上 Agent 必须自托管。
  if (endpoint !== '' || !opts.allowEmptyEndpoint) {
    const unsafe = checkEndpointSafety(endpoint)
    if (unsafe) return { ok: false, error: unsafe }
  }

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

  let priceUsdCents: number | null = null
  const rawUsd = body.priceUsdCents
  if (rawUsd !== undefined && rawUsd !== null && rawUsd !== '') {
    const n = typeof rawUsd === 'number'
      ? rawUsd
      : /^\d+$/.test(String(rawUsd).trim()) ? Number(String(rawUsd).trim()) : Number.NaN
    if (!isValidPerCallUsdCents(n)) {
      return { ok: false, error: 'priceUsdCents 必须是 1..10000000 的整数（美元美分）' }
    }
    priceUsdCents = n
  }
  // 按次必须有开发者定价（无全局兜底价）。
  if (pricingType === 'per_call' && priceUsdCents === null) {
    return { ok: false, error: '按次定价必须提供大于 0 的 priceUsdCents（美元美分）' }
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

  // 开发者自备法币收款链接：https only，长度 ≤ 2048；空值表示清除。
  let paymentLinkUrl: string | null = null
  const rawLink = body.paymentLinkUrl
  if (rawLink !== undefined && rawLink !== null && rawLink !== '') {
    if (typeof rawLink !== 'string') {
      return { ok: false, error: 'paymentLinkUrl 必须是字符串' }
    }
    const link = rawLink.trim()
    if (link.length > 2048) {
      return { ok: false, error: 'paymentLinkUrl 不能超过 2048 字符' }
    }
    let parsed: URL
    try {
      parsed = new URL(link)
    } catch {
      return { ok: false, error: 'paymentLinkUrl 不是合法 URL' }
    }
    if (parsed.protocol !== 'https:') {
      return { ok: false, error: 'paymentLinkUrl 必须使用 https://' }
    }
    paymentLinkUrl = link
  }

  // 发布者支付回调密钥：只写不读；空字符串表示清除，未传表示保持原值。
  let paymentWebhookSecret: string | null | undefined
  if (body.paymentWebhookSecret !== undefined) {
    if (body.paymentWebhookSecret === null || body.paymentWebhookSecret === '') {
      paymentWebhookSecret = null
    } else if (typeof body.paymentWebhookSecret !== 'string') {
      return { ok: false, error: 'paymentWebhookSecret 必须是字符串' }
    } else {
      const secret = body.paymentWebhookSecret.trim()
      if (secret.length < 16 || secret.length > 200) {
        return { ok: false, error: 'paymentWebhookSecret 长度必须在 16..200 字符' }
      }
      paymentWebhookSecret = secret
    }
  }

  return {
    ok: true, endpoint, protocol, tags, visibility, pricingType, priceUsdCents, priceWei,
    paymentLinkUrl, paymentWebhookSecret,
  }
}

// ── PUT /:chain/:agentId ────────────────────────────────────────────────────

router.put('/:chain/:agentId', apiKeyAuth, authMiddleware, async (req: Request, res: Response) => {
  try {
    const chain = parseListingChain(req.params.chain)
    if (!chain) return fail(res, 400, 'INVALID_CHAIN', `chain 必须是 ${CHAIN_LABEL}`)
    const agentId = parseListingAgentId(chain, req.params.agentId)
    if (agentId === null) {
      return fail(res, 400, 'INVALID_AGENT_ID', chain === 'central' ? '中心化 agentId 必须是负整数' : 'agentId 必须是正整数')
    }

    const input = normalizeListingInput(req.body ?? {}, { allowEmptyEndpoint: chain === 'central' })
    if (!input.ok) return fail(res, 400, 'INVALID_LISTING', input.error!)

    const gate = await authorizeOwner(req, chain, agentId)
    if (!gate.ok) return fail(res, gate.status, gate.code, gate.message)

    // 口径 #11：链上 Agent 的 agentWallet 必须已绑定到 owner。中心化 Agent 没有链上钱包，跳过。
    if (!gate.central) {
      const wallet = await readAgentWallet(chain as 'bsc' | 'ethereum' | 'base', BigInt(agentId))
      if (!wallet || wallet.toLowerCase() !== gate.address) {
        return fail(res, 409, 'WALLET_NOT_BOUND', 'agentWallet 未绑定到 owner，请先完成钱包重绑')
      }
    }

    const pool = getPool()

    // 中心化 + 不填端点 = 平台托管：平台自己就是运行时，没有外部服务可探活。
    const platformHosted = gate.central && input.endpoint === ''
    let status: 'live' | 'failed' = 'live'
    let probe: ProbeResult | null = null
    let retryAfterDate: Date | null = null

    if (!platformHosted) {
      // 24h 重试冷却：以 agent_endpoints 的主端点为唯一依据（068 后无 listing 回落）。
      const primaryBefore = primaryEndpointOf(await listAgentEndpoints(chain, agentId))
      if (
        primaryBefore?.status === 'failed' &&
        primaryBefore.retryAfter &&
        new Date(primaryBefore.retryAfter).getTime() > Date.now()
      ) {
        return fail(res, 429, 'RETRY_TOO_SOON', '探活失败后 24h 内不能重试', {
          retryAfter: new Date(primaryBefore.retryAfter).toISOString(),
        })
      }

      probe = await probeListing(input.endpoint!, input.protocol!)
      retryAfterDate = probe.ok ? null : new Date(Date.now() + RETRY_AFTER_MS)
      status = probe.ok ? 'live' : 'failed'
    }
    // agent_listings 只记上架意图（可见性 + 定价）；端点与探活写 agent_endpoints。
    const { rows } = await pool.query(
      `INSERT INTO agent_listings
         (chain, agent_id, visibility, pricing_type, price_usd_cents, price_wei, payment_link_url, payment_webhook_secret, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NOW())
       ON CONFLICT (chain, agent_id) DO UPDATE
         SET visibility = EXCLUDED.visibility,
             pricing_type = EXCLUDED.pricing_type,
             price_usd_cents = EXCLUDED.price_usd_cents,
             price_wei = EXCLUDED.price_wei,
             payment_link_url = EXCLUDED.payment_link_url,
             payment_webhook_secret = CASE WHEN $9 THEN EXCLUDED.payment_webhook_secret
                                           ELSE agent_listings.payment_webhook_secret END,
             updated_at = NOW()
       RETURNING *`,
      [
        chain, agentId, input.visibility, input.pricingType, input.priceUsdCents ?? null, input.priceWei,
        input.paymentLinkUrl ?? null, input.paymentWebhookSecret ?? null,
        input.paymentWebhookSecret !== undefined,
      ],
    )

    if (platformHosted) {
      // 平台托管：没有任何外部端点，把历史外部端点置为下架，避免市场继续调用旧地址。
      await setAgentEndpointStatus(chain, agentId, 'delisted')
    } else {
      // 端点写入唯一事实源。探活失败也写，保留失败原因与 24h 冷却。
      await upsertAgentEndpoint({
        chain,
        agentId,
        kind: input.protocol!,
        url: input.endpoint!,
        isPrimary: true,
        status,
        probeResult: probe,
        probedAt: new Date(),
        retryAfter: retryAfterDate,
      })
      // 换协议 / 换地址后，其它端点不应再对外可见。
      await delistOtherAgentEndpoints(chain, agentId, input.protocol!, input.endpoint!)

      if (!probe!.ok) {
        return fail(res, 422, 'PROBE_FAILED', '探活失败，暂不可上架', {
          probe,
          retryAfter: retryAfterDate?.toISOString() ?? null,
        })
      }
    }

    // 上架标签即开发者声明，落进 agent_specs（此后派生刷新不再覆盖）。
    await declareAgentSpecTags(chain, agentId, input.tags!, gate.address)

    res.json({ ok: true, listing: await buildListingView(rows[0]) })
    // Base 链价格会影响 Keel 目录展示价（最低按次价）：后台同步，不阻塞响应。
    if (chain === 'base') void tenantPayeePort().syncListingAmount(gate.address)
  } catch (err: any) {
    console.error('[agent-listings] put error:', err?.message)
    fail(res, 500, 'INTERNAL', '上架失败')
  }
})

// ── PUT /:chain/:agentId/pricing ────────────────────────────────────────────
// 只改定价意图：不动端点、不重新探活（与 PUT /:chain/:agentId 的区别）。
// 按次价的权威值是 `price_usd_cents`（美元美分），402 实际报价按该链 USDC 精度
// 折算（见 services/per-call-price.ts）；中心化 Agent 同样适用（chain='central'）。

router.put('/:chain/:agentId/pricing', apiKeyAuth, authMiddleware, async (req: Request, res: Response) => {
  try {
    const chain = parseListingChain(req.params.chain)
    if (!chain) return fail(res, 400, 'INVALID_CHAIN', `chain 必须是 ${CHAIN_LABEL}`)
    const agentId = parseListingAgentId(chain, req.params.agentId)
    if (agentId === null) {
      return fail(res, 400, 'INVALID_AGENT_ID', chain === 'central' ? '中心化 agentId 必须是负整数' : 'agentId 必须是正整数')
    }

    const body = req.body ?? {}
    let pricingType: string | null = null
    if (body.pricingType !== undefined && body.pricingType !== null && body.pricingType !== '') {
      pricingType = String(body.pricingType)
      if (!PRICING_TYPES.includes(pricingType)) {
        return fail(res, 400, 'INVALID_PRICING', 'pricingType 必须是 subscription / per_call / free')
      }
    }

    let priceUsdCents: number | null = null
    const rawUsd = body.priceUsdCents
    if (rawUsd !== undefined && rawUsd !== null && rawUsd !== '') {
      const n = typeof rawUsd === 'number'
        ? rawUsd
        : /^\d+$/.test(String(rawUsd).trim()) ? Number(String(rawUsd).trim()) : Number.NaN
      if (!isValidPerCallUsdCents(n)) {
        return fail(res, 400, 'INVALID_PRICING', 'priceUsdCents 必须是 1..10000000 的整数（美元美分）')
      }
      priceUsdCents = n
    }
    if (pricingType === 'per_call' && priceUsdCents === null) {
      return fail(res, 400, 'INVALID_PRICING', '按次定价必须提供大于 0 的 priceUsdCents')
    }

    const gate = await authorizeOwner(req, chain, agentId)
    if (!gate.ok) return fail(res, gate.status, gate.code, gate.message)

    // 只更新已有上架记录：没有上架意图就不该有价格（否则市场看不到、也无法调用）。
    const { rows } = await getPool().query(
      `UPDATE agent_listings
          SET pricing_type = $3, price_usd_cents = $4, updated_at = NOW()
        WHERE chain = $1 AND agent_id = $2
        RETURNING *`,
      [chain, agentId, pricingType, priceUsdCents],
    )
    if (rows.length === 0) {
      return fail(res, 404, 'LISTING_NOT_FOUND', '上架记录不存在，请先完成上架再设置价格')
    }

    res.json({ ok: true, listing: await buildListingView(rows[0]) })
    // 调价后同步 Keel 目录展示价（amount 在签名域内，只能走 PATCH）。
    if (chain === 'base') void tenantPayeePort().syncListingAmount(gate.address)
  } catch (err: any) {
    console.error('[agent-listings] pricing error:', err?.message)
    fail(res, 500, 'INTERNAL', '定价更新失败')
  }
})

// ── DELETE /:chain/:agentId ─────────────────────────────────────────────────

router.delete('/:chain/:agentId', apiKeyAuth, authMiddleware, async (req: Request, res: Response) => {
  try {
    const chain = parseListingChain(req.params.chain)
    if (!chain) return fail(res, 400, 'INVALID_CHAIN', `chain 必须是 ${CHAIN_LABEL}`)
    const agentId = parseListingAgentId(chain, req.params.agentId)
    if (agentId === null) {
      return fail(res, 400, 'INVALID_AGENT_ID', chain === 'central' ? '中心化 agentId 必须是负整数' : 'agentId 必须是正整数')
    }

    const gate = await authorizeOwner(req, chain, agentId)
    if (!gate.ok) return fail(res, gate.status, gate.code, gate.message)

    const { rows } = await getPool().query(
      `SELECT chain FROM agent_listings WHERE chain = $1 AND agent_id = $2 LIMIT 1`,
      [chain, agentId],
    )
    if (rows.length === 0) return fail(res, 404, 'LISTING_NOT_FOUND', '上架记录不存在')

    // 068：下架 = 把端点置 delisted（端点表是市场可见性的事实源）。
    await setAgentEndpointStatus(chain, agentId, 'delisted')

    res.json({ ok: true })
  } catch (err: any) {
    console.error('[agent-listings] delete error:', err?.message)
    fail(res, 500, 'INTERNAL', '下架失败')
  }
})

// ── GET /:chain/:agentId（公开） ────────────────────────────────────────────

router.get('/:chain/:agentId', async (req: Request, res: Response) => {
  try {
    const chain = parseListingChain(req.params.chain)
    if (!chain) return fail(res, 400, 'INVALID_CHAIN', `chain 必须是 ${CHAIN_LABEL}`)
    const agentId = parseListingAgentId(chain, req.params.agentId)
    if (agentId === null) {
      return fail(res, 400, 'INVALID_AGENT_ID', chain === 'central' ? '中心化 agentId 必须是负整数' : 'agentId 必须是正整数')
    }

    const { rows } = await getPool().query(
      `SELECT chain, agent_id, visibility, pricing_type, price_usd_cents, price_wei, payment_link_url, created_at, updated_at
         FROM agent_listings
        WHERE chain = $1 AND agent_id = $2
        LIMIT 1`,
      [chain, agentId],
    )
    if (rows.length === 0) return fail(res, 404, 'LISTING_NOT_FOUND', '上架记录不存在')

    // 068：端点 / 探活 / 标签读新表，输出形状不变。
    res.json(await buildListingView(rows[0]))
  } catch (err: any) {
    console.error('[agent-listings] get error:', err?.message)
    fail(res, 500, 'INTERNAL', '查询上架状态失败')
  }
})

// ── POST /:chain/:agentId/probe ─────────────────────────────────────────────

router.post('/:chain/:agentId/probe', apiKeyAuth, authMiddleware, async (req: Request, res: Response) => {
  try {
    const chain = parseListingChain(req.params.chain)
    if (!chain) return fail(res, 400, 'INVALID_CHAIN', `chain 必须是 ${CHAIN_LABEL}`)
    const agentId = parseListingAgentId(chain, req.params.agentId)
    if (agentId === null) {
      return fail(res, 400, 'INVALID_AGENT_ID', chain === 'central' ? '中心化 agentId 必须是负整数' : 'agentId 必须是正整数')
    }

    const gate = await authorizeOwner(req, chain, agentId)
    if (!gate.ok) return fail(res, gate.status, gate.code, gate.message)

    const pool = getPool()
    // 068：重探对象只来自 agent_endpoints 的主端点；listing 行仅用于「是否上架过」。
    const primary = primaryEndpointOf(await listAgentEndpoints(chain, agentId))
    const { rows: listingRows } = await pool.query(
      `SELECT chain, agent_id, visibility, pricing_type, price_usd_cents, price_wei, payment_link_url, created_at, updated_at
         FROM agent_listings WHERE chain = $1 AND agent_id = $2 LIMIT 1`,
      [chain, agentId],
    )
    const listing = listingRows[0]
    if (!listing || !primary) return fail(res, 404, 'LISTING_NOT_FOUND', '上架记录不存在')
    const protocol = primary.kind as ProbeProtocol
    if (!PROTOCOLS.includes(protocol)) {
      return fail(res, 400, 'UNSUPPORTED_PROTOCOL', '只有 a2a / mcp 端点支持探活')
    }

    const force = String(req.query.force ?? '').toLowerCase() === 'true'
    if (
      !force &&
      primary.status === 'failed' &&
      primary.retryAfter &&
      new Date(primary.retryAfter).getTime() > Date.now()
    ) {
      return fail(res, 429, 'RETRY_TOO_SOON', '探活失败后 24h 内不能重试', {
        retryAfter: new Date(primary.retryAfter).toISOString(),
      })
    }

    const probe = await probeListing(primary.url, protocol)
    const retryAfterDate = probe.ok ? null : new Date(Date.now() + RETRY_AFTER_MS)
    const status = probe.ok ? 'live' : 'failed'

    // 重探结果写 agent_endpoints（端点与探活的唯一事实源）。
    await upsertAgentEndpoint({
      chain,
      agentId,
      kind: protocol,
      url: primary.url,
      isPrimary: true,
      status,
      probeResult: probe,
      probedAt: new Date(),
      retryAfter: retryAfterDate,
    })

    if (!probe.ok) {
      return fail(res, 422, 'PROBE_FAILED', '探活失败', {
        probe,
        retryAfter: retryAfterDate?.toISOString() ?? null,
      })
    }

    res.json({ ok: true, listing: await buildListingView(listing) })
  } catch (err: any) {
    console.error('[agent-listings] probe error:', err?.message)
    fail(res, 500, 'INTERNAL', '重新探活失败')
  }
})

export default router
