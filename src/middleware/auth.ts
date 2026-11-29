// ---------------------------------------------------------------------------
// Actora Gateway — Auth Middleware
// ---------------------------------------------------------------------------
// EIP-191 wallet signature auth + JWT + auto tenant creation.
// ---------------------------------------------------------------------------

import crypto from 'crypto'
import { Request, Response, NextFunction } from 'express'
import { ethers } from 'ethers'
import jwt from 'jsonwebtoken'
import {
  AUTH_MESSAGE_VERSION,
  AUTH_VERSION_HEADER,
  buildLegacyAuthMessage,
  buildSiweMessage,
  validateSiweMessage,
} from '@actora/sdk/auth'
import { config } from '../config'
import { getPool } from '../lib/db'
import {
  createPartnerTenantWithApiKey,
  createUserTenantWithApiKey,
  setTenantApiKeyHash,
} from '../platform/services/tenant-store'
import { getRedis } from './rate-limiter'

export interface TenantContext {
  id: string
  walletAddress: string
  planId: string
  planSlug: string
  quotaDaily: number
  quotaUsed: number
  /** 自然月 token 配额，来自 plans.quota_monthly（恒为正数，0 不再表示不限） */
  quotaMonthly: number
  /** 托管 Agent 数量上限，来自 plans.max_agents（0 = 未订阅，代码侧按 Free 档兜底） */
  maxAgents: number
  rateLimitRpm: number
  maxConcurrent: number
  status: string
  /** R14: tenant category — 'user' (registered) | 'partner' (B-end integration) */
  kind: string
  /** P9: tenant-level override for parallel tasks (NULL = inherit plan.features.parallel_tasks) */
  allowParallelTasks: boolean | null
  /** P9: plan.features JSONB — contains parallel_tasks capability bit */
  planFeatures: Record<string, unknown> | null
}

declare global {
  namespace Express {
    interface Request {
      tenant?: TenantContext
    }
  }
}

interface Challenge {
  address: string
  timestamp: number
  nonce: string
  /** SIWE-lite（v2）挑战：域 / 来源 / 签发时间；旧格式挑战无这些字段。 */
  domain?: string
  uri?: string
  issuedAt?: string
}

// Challenge TTL in seconds (matches the 5-minute window)
const CHALLENGE_TTL_SEC = 5 * 60

// ── API key issuance & hashing (R19.1, D8/T2) ─────────────────────────────
// New keys are stored ONLY as SHA-256 digests (api_key_hash) and returned to
// the caller exactly once at issuance. Legacy plaintext keys (tenants.api_key)
// remain readable and keep working via the fallback match in apiKeyAuth.
export function hashApiKey(apiKey: string): string {
  return crypto.createHash('sha256').update(apiKey).digest('hex')
}

export function generateApiKey(): string {
  return 'actora_' + crypto.randomBytes(16).toString('hex')
}

/**
 * 统一会话令牌签发入口。
 * 钱包登录与 OAuth 授权服务器共用同一函数：OAuth 通过 extraClaims 叠加
 * `aud` / `scope` / `jti`，缺省时不加任何声明，行为与原有 jwt.sign 完全一致。
 * 校验侧（authMiddleware）只读 tenantId，因此新增声明对老链路无影响。
 */
export function signSessionToken(
  payload: { tenantId: string; walletAddress: string },
  ttlSec: number = config.sessionTtlSec,
  extraClaims: Record<string, unknown> = {}
): string {
  return jwt.sign({ ...payload, ...extraClaims }, config.jwtSecret, { expiresIn: ttlSec })
}

// ── Shared tenant loading (single source of truth for SQL + row mapping) ──
// Used by verifyChallenge (by wallet), authMiddleware (by JWT tenant id) and
// apiKeyAuth (by api_key). Must always include t.kind ('user' | 'partner'),
// allow_parallel_tasks and plan.features (P9 capability bits for parallel tasks).
const TENANT_SELECT_COLUMNS = `t.id, t.wallet_address, t.status, t.api_key, t.api_key_hash,
        t.quota_daily, t.quota_used, t.rate_limit_rpm, t.max_concurrent,
        t.kind, t.allow_parallel_tasks,
        p.id as plan_id, p.slug as plan_slug, p.features as plan_features,
        p.quota_monthly as plan_quota_monthly,
        p.max_agents as plan_max_agents`

async function queryTenant(where: string, params: unknown[]): Promise<any> {
  const { rows } = await getPool().query(
    `SELECT ${TENANT_SELECT_COLUMNS}
     FROM tenants t
     LEFT JOIN plans p ON t.plan_id = p.id
     WHERE ${where}`,
    params
  )
  return rows[0] ?? null
}

function rowToTenant(row: any): TenantContext {
  return {
    id: row.id,
    walletAddress: row.wallet_address,
    planId: row.plan_id || '',
    planSlug: row.plan_slug || 'free',
    quotaDaily: row.quota_daily,
    quotaUsed: row.quota_used,
    quotaMonthly: Number(row.plan_quota_monthly ?? 0),
    maxAgents: Number(row.plan_max_agents ?? 0),
    rateLimitRpm: row.rate_limit_rpm,
    maxConcurrent: row.max_concurrent,
    status: row.status,
    kind: row.kind ?? 'user',
    allowParallelTasks: row.allow_parallel_tasks ?? null,
    planFeatures: row.plan_features ?? null,
  }
}

/**
 * Store a challenge in Redis so it works across PM2 cluster workers.
 * Falls back to an in-memory Map when Redis is unavailable (single-process dev).
 */
const fallbackMap = new Map<string, Challenge>()

function challengeKey(address: string): string {
  return `auth:challenge:${address}`
}

async function saveChallenge(address: string, challenge: Challenge): Promise<void> {
  const r = getRedis()
  if (r) {
    await r.setex(challengeKey(address), CHALLENGE_TTL_SEC, JSON.stringify(challenge))
  } else {
    fallbackMap.set(address, challenge)
  }
}

async function loadChallenge(address: string): Promise<Challenge | undefined> {
  const r = getRedis()
  if (r) {
    const raw = await r.get(challengeKey(address))
    if (raw) return JSON.parse(raw) as Challenge
    return undefined
  }
  return fallbackMap.get(address)
}

async function deleteChallenge(address: string): Promise<void> {
  const r = getRedis()
  if (r) {
    await r.del(challengeKey(address))
  } else {
    fallbackMap.delete(address)
  }
}

/** 归一化请求来源：显式 ?origin= > Origin 头 > 服务端兜底（旧客户端不传）。 */
function resolveRequestOrigin(req: Request): { origin: string; domain: string } | null {
  const provided = typeof req.query.origin === 'string'
    ? req.query.origin
    : (typeof req.headers.origin === 'string' ? req.headers.origin : undefined)
  const candidate = provided || config.siweFallbackOrigin
  if (!candidate) return null
  try {
    const url = new URL(candidate)
    return { origin: `${url.protocol}//${url.host}`, domain: url.host }
  } catch {
    return null
  }
}

/** 允许的站点来源（未配置 = 开发环境，跳过白名单）。 */
function isAllowedOrigin(origin: string): boolean {
  const allowed = config.siweOrigins ?? []
  return allowed.length === 0 || allowed.includes(origin)
}

/** 由允许来源派生 SIWE 域白名单（EIP-4361 的 domain = URI 主机）。 */
function allowedSiweDomains(): string[] {
  return (config.siweOrigins ?? [])
    .map((origin) => {
      try {
        return new URL(origin).host
      } catch {
        return ''
      }
    })
    .filter(Boolean)
}

export async function getChallenge(req: Request, res: Response): Promise<void> {
  const address = (req.query.address as string || '').toLowerCase()
  if (!address) {
    res.status(400).json({ error: 'Missing wallet address' })
    return
  }

  // 客户端显式声明的来源必须在白名单内；未声明时用服务端兜底来源（旧客户端）。
  const declared = typeof req.query.origin === 'string' ? req.query.origin : undefined
  const origin = resolveRequestOrigin(req)
  if (!origin) {
    res.status(400).json({ error: 'Missing or invalid origin' })
    return
  }
  if (declared && !isAllowedOrigin(origin.origin)) {
    res.status(400).json({ error: 'Origin not allowed' })
    return
  }

  const timestamp = Math.floor(Date.now() / 1000)
  const nonce = crypto.randomBytes(16).toString('hex')
  const issuedAt = new Date().toISOString()
  // 旧格式（兼容期）：老客户端仍旧签这个字段
  const challenge = buildLegacyAuthMessage(timestamp, nonce)
  // 新格式：SIWE-lite，客户端在请求头带 X-Auth-Version: 2
  const message = buildSiweMessage({
    domain: origin.domain,
    address,
    uri: origin.origin,
    nonce,
    issuedAt,
  })

  await saveChallenge(address, {
    address,
    timestamp,
    nonce,
    domain: origin.domain,
    uri: origin.origin,
    issuedAt,
  })

  res.json({
    challenge,
    message,
    version: AUTH_MESSAGE_VERSION,
    domain: origin.domain,
    uri: origin.origin,
    issued_at: issuedAt,
    timestamp,
    nonce,
  })
}

export async function verifyChallenge(req: Request, res: Response): Promise<void> {
  const { wallet_address, signature, nonce, intent } = req.body
  // R19.1: intent='partner' provisions a B-end tenant (kind='partner') on first
  // sign-in. Registered users (C-end) omit intent. Existing tenants keep their
  // original kind regardless of intent — one wallet maps to one tenant (T3).
  const wantPartner = intent === 'partner'

  if (!wallet_address || !signature) {
    res.status(400).json({ error: 'Missing wallet_address or signature' })
    return
  }

  const address = wallet_address.toLowerCase()
  const challenge = await loadChallenge(address)

  if (!challenge || challenge.nonce !== nonce) {
    res.status(401).json({ error: 'Challenge expired or not found. Please request a new challenge.' })
    return
  }

  // 协议版本由客户端请求头声明：2 = SIWE-lite，缺省按旧格式验签（兼容期）。
  const wantsSiwe = String(req.headers[AUTH_VERSION_HEADER.toLowerCase()] ?? '') === String(AUTH_MESSAGE_VERSION)
  // 使用服务端保存的挑战参数（权威值）重建 message —— 不信任客户端传入的
  // timestamp：前端若用自身 Date.now()/1000，跨秒时会重建出不同 message 导致 401。
  let expectedMessage: string
  if (wantsSiwe && challenge.issuedAt && challenge.domain && challenge.uri) {
    expectedMessage = buildSiweMessage({
      domain: challenge.domain,
      address,
      uri: challenge.uri,
      nonce: challenge.nonce,
      issuedAt: challenge.issuedAt,
    })
    // 纵深防御：域白名单 / 同源 / ±5 分钟时效
    const invalid = validateSiweMessage(expectedMessage, { allowedDomains: allowedSiweDomains() })
    if (invalid) {
      res.status(401).json({ error: invalid })
      return
    }
  } else {
    expectedMessage = buildLegacyAuthMessage(challenge.timestamp, challenge.nonce)
  }
  let recovered: string
  try {
    recovered = ethers.verifyMessage(expectedMessage, signature).toLowerCase()
  } catch {
    res.status(401).json({ error: 'Invalid signature' })
    return
  }

  if (recovered !== address) {
    res.status(401).json({ error: 'Signature does not match wallet address' })
    return
  }

  await deleteChallenge(address)

  const pool = getPool()
  let tenant: TenantContext | null = null
  let apiKey: string | null = null
  let isNew = false

  const row = await queryTenant('LOWER(t.wallet_address) = $1', [address])

  if (row) {
    if (row.status === 'suspended') {
      res.status(403).json({ error: 'Account suspended' })
      return
    }
    // Legacy tenants without any key get a new hashed key issued exactly once.
    // Hashed-key tenants (api_key NULL, api_key_hash set) never receive a key again.
    if (!row.api_key && !row.api_key_hash) {
      apiKey = generateApiKey()
      await setTenantApiKeyHash(row.id, hashApiKey(apiKey))
      isNew = true
    } else {
      apiKey = row.api_key || null
    }
    tenant = rowToTenant(row)
    ;(tenant as any).apiKey = apiKey
  } else if (wantPartner) {
    // R19.1 B-end self-service: no dedicated partner tier — inherit the Free
    // plan so every tenant carries a positive quota (0 is never "unlimited").
    // Subscribing later overwrites plan_id / quota via applyPlanToTenant.
    const freePlan = await pool.query(
      `SELECT id, features, quota_daily, quota_monthly, max_agents FROM plans WHERE slug = 'free' LIMIT 1`
    )
    const planId = freePlan.rows[0]?.id || null
    const freeQuotaDaily = Number(freePlan.rows[0]?.quota_daily ?? 5000)
    const freeQuotaMonthly = Number(freePlan.rows[0]?.quota_monthly ?? 150000)
    const freeMaxAgents = Number(freePlan.rows[0]?.max_agents ?? 1)
    apiKey = generateApiKey()
    const inserted = await createPartnerTenantWithApiKey(
      address,
      planId,
      freeQuotaDaily,
      hashApiKey(apiKey)
    )
    tenant = {
      id: inserted.id,
      walletAddress: address,
      planId: planId || '',
      planSlug: 'free',
      quotaDaily: freeQuotaDaily,
      quotaUsed: 0,
      quotaMonthly: freeQuotaMonthly,
      maxAgents: freeMaxAgents,
      rateLimitRpm: 5,
      maxConcurrent: 1,
      status: 'active',
      kind: 'partner',
      allowParallelTasks: null,
      planFeatures: freePlan.rows[0]?.features ?? null,
    }
    ;(tenant as any).apiKey = apiKey
    isNew = true
  } else {
    const freePlan = await pool.query(
      `SELECT id, features, quota_daily, quota_monthly, max_agents FROM plans WHERE slug = 'free' LIMIT 1`
    )
    const planId = freePlan.rows[0]?.id || null
    const freeQuotaDaily = freePlan.rows[0]?.quota_daily ?? 0
    const freeQuotaMonthly = freePlan.rows[0]?.quota_monthly ?? 0
    const freeMaxAgents = freePlan.rows[0]?.max_agents ?? 1
    apiKey = generateApiKey()

    const inserted = await createUserTenantWithApiKey(
      address,
      planId,
      freeQuotaDaily,
      hashApiKey(apiKey)
    )
    tenant = {
      id: inserted.id,
      walletAddress: address,
      planId: planId || '',
      planSlug: 'free',
      quotaDaily: freeQuotaDaily,
      quotaUsed: 0,
      quotaMonthly: Number(freeQuotaMonthly),
      maxAgents: Number(freeMaxAgents),
      rateLimitRpm: 5,
      maxConcurrent: 1,
      status: 'active',
      kind: 'user',
      allowParallelTasks: null,
      planFeatures: freePlan.rows[0]?.features ?? null,
    }
    // Return api_key on first registration only
    ;(tenant as any).apiKey = apiKey
    isNew = true
  }

  const token = signSessionToken({ tenantId: tenant.id, walletAddress: tenant.walletAddress })

  res.json({
    access_token: token,
    expires_in: config.sessionTtlSec,
    tenant,
    api_key: apiKey,
    is_new: isNew,
  })
}

export async function authMiddleware(req: Request, res: Response, next: NextFunction): Promise<void> {
  // Already authenticated via X-Api-Key
  if (req.tenant) {
    next()
    return
  }

  const authHeader = req.headers.authorization
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    res.status(401).json({ error: 'Missing or invalid Authorization header' })
    return
  }

  const token = authHeader.slice(7)
  let decoded: { tenantId: string; walletAddress: string }
  try {
    decoded = jwt.verify(token, config.jwtSecret) as typeof decoded
  } catch {
    res.status(401).json({ error: 'Invalid or expired token' })
    return
  }

  try {
    const row = await queryTenant('t.id = $1', [decoded.tenantId])
    if (!row) {
      res.status(401).json({ error: 'Tenant not found' })
      return
    }
    if (row.status === 'suspended') {
      res.status(403).json({ error: 'Account suspended' })
      return
    }
    req.tenant = rowToTenant(row)
    next()
  } catch (err) {
    next(err)
  }
}

// ── API Key retrieval ──────────────────────────────────────────────────

export async function getApiKey(req: Request, res: Response): Promise<void> {
  if (!req.tenant) {
    res.status(401).json({ error: 'Authentication required' })
    return
  }

  const pool = getPool()
  const result = await pool.query(
    `SELECT api_key FROM tenants WHERE id = $1`,
    [req.tenant.id]
  )

  if (result.rows.length === 0 || !result.rows[0].api_key) {
    // R19.1: hashed-key tenants never store plaintext — the key is shown once
    // at issuance. A rotation endpoint (R19.2 panel) will be the recovery path.
    res.status(404).json({ error: 'API key not found (hashed keys are shown once at issuance)' })
    return
  }

  res.json({ api_key: result.rows[0].api_key })
}

// ── X-Api-Key authentication (alternative to JWT) ──────────────────────

/**
 * 解析 API Key → 租户。
 * 先匹配租户主 Key（新 Key 存 hash，存量回退明文），再匹配无钱包用户
 * 领取时签发的 `tenant_access_keys`（可多把、可单独撤销）。
 */
async function lookupApiKey(apiKey: string): Promise<TenantContext | null> {
  // R19.1: match the SHA-256 digest first (new keys), fall back to the legacy
  // plaintext column (pre-migration tenants).
  const direct = await queryTenant('t.api_key_hash = $1 OR t.api_key = $2', [hashApiKey(apiKey), apiKey])
  if (direct) return rowToTenant(direct)

  const { rows } = await getPool().query(
    `SELECT t.id
       FROM tenants t
       JOIN tenant_access_keys k ON k.tenant_id = t.id
      WHERE k.key_hash = $1 AND k.revoked_at IS NULL
      LIMIT 1`,
    [hashApiKey(apiKey)]
  )
  if (rows.length === 0) return null
  const row = await queryTenant('t.id = $1', [rows[0].id])
  return row ? rowToTenant(row) : null
}

/** 供 MCP 等非中间件入口复用：无效/不存在返回 null。 */
export async function resolveTenantByApiKey(apiKey: string): Promise<TenantContext | null> {
  if (!apiKey) return null
  return lookupApiKey(apiKey)
}

export function apiKeyAuth(req: Request, res: Response, next: NextFunction): void {
  const apiKey = req.headers['x-api-key'] as string
  if (!apiKey) {
    // No API key header → let JWT auth handle it
    next()
    return
  }

  lookupApiKey(apiKey)
    .then(tenant => {
      if (!tenant) {
        res.status(401).json({ error: 'Invalid API key' })
        return
      }
      if (tenant.status === 'suspended') {
        res.status(403).json({ error: 'Account suspended' })
        return
      }
      req.tenant = tenant
      next()
    })
    .catch(err => {
      next(err)
    })
}
