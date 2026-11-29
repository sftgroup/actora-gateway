// ---------------------------------------------------------------------------
// Actora Gateway — OAuth 2.0 授权服务器（供目录型 MCP 客户端使用）
// ---------------------------------------------------------------------------
// 端点：
//   GET  /.well-known/oauth-protected-resource      (RFC 9728)
//   GET  /.well-known/oauth-authorization-server    (RFC 8414)
//   POST /oauth/register                            (RFC 7591 动态注册)
//   GET  /oauth/authorize                           → 跳转前端同意页
//   POST /oauth/authorize/approve                   → 需要网页登录 JWT
//   POST /oauth/token                               授权码 / 刷新令牌
//   POST /oauth/revoke                              (RFC 7009)
//
// 与现有鉴权的关系：access token 就是 signSessionToken 签出的 JWT（多 aud/scope/jti），
// authMiddleware 与工具内部校验逻辑完全复用，不引入第二套令牌体系。
// ---------------------------------------------------------------------------

import { Router, Request, Response } from 'express'
import express from 'express'
import jwt from 'jsonwebtoken'
import { config } from '../config'
import { getPool } from '../lib/db'
import { authMiddleware, signSessionToken } from '../middleware/auth'
import {
  AUTH_CODE_TTL_SEC,
  AUTH_REQUEST_TTL_SEC,
  SCOPE_WRITE,
  hasScope,
  isValidRedirectUri,
  parseScopeList,
  randomToken,
  scopesFromClaims,
  sha256Hex,
  verifyPkce,
} from '../lib/oauth'

export const wellKnownRouter = Router()
export const oauthRouter = Router()

// 注册端点限流：同一 IP 每分钟 10 次（进程内存即可，网关为单实例 fork 模式）。
const REGISTER_LIMIT = 10
const REGISTER_WINDOW_MS = 60_000
const registerHits = new Map<string, { count: number; resetAt: number }>()

function registerAllowed(ip: string): boolean {
  const now = Date.now()
  const hit = registerHits.get(ip)
  if (!hit || hit.resetAt <= now) {
    registerHits.set(ip, { count: 1, resetAt: now + REGISTER_WINDOW_MS })
    if (registerHits.size > 5000) {
      for (const [k, v] of registerHits) if (v.resetAt <= now) registerHits.delete(k)
    }
    return true
  }
  if (hit.count >= REGISTER_LIMIT) return false
  hit.count += 1
  return true
}

function oauthError(res: Response, status: number, error: string, description?: string): void {
  res.status(status).json({
    error,
    ...(description ? { error_description: description } : {}),
  })
}

/** 带 state 的错误回跳：只有 redirect_uri 已与注册值完全匹配时才允许调用。 */
function redirectWithError(redirectUri: string, error: string, description: string, state?: string): string {
  const u = new URL(redirectUri)
  u.searchParams.set('error', error)
  u.searchParams.set('error_description', description)
  if (state) u.searchParams.set('state', state)
  return u.toString()
}

interface ClientRow {
  client_id: string
  client_name: string
  redirect_uris: string[]
  disabled_at: Date | string | null
}

async function loadClient(clientId: string): Promise<ClientRow | null> {
  const { rows } = await getPool().query(
    `SELECT client_id, client_name, redirect_uris, disabled_at
       FROM oauth_clients WHERE client_id = $1`,
    [clientId]
  )
  return (rows[0] as ClientRow) ?? null
}

function issuer(): string {
  return config.oauthIssuer
}

// ── 元数据 ────────────────────────────────────────────────────────────────

wellKnownRouter.get('/.well-known/oauth-protected-resource', (_req: Request, res: Response) => {
  res.json({
    resource: `${issuer()}/mcp/oauth`,
    authorization_servers: [issuer()],
    scopes_supported: ['mcp:read', 'mcp:write'],
    bearer_methods_supported: ['header'],
    resource_name: 'Actora MCP',
    resource_documentation: 'https://actora.codes/docs/mcp',
  })
})

wellKnownRouter.get('/.well-known/oauth-authorization-server', (_req: Request, res: Response) => {
  res.json({
    issuer: issuer(),
    authorization_endpoint: `${issuer()}/oauth/authorize`,
    token_endpoint: `${issuer()}/oauth/token`,
    registration_endpoint: `${issuer()}/oauth/register`,
    revocation_endpoint: `${issuer()}/oauth/revoke`,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none'],
    scopes_supported: ['mcp:read', 'mcp:write'],
    service_documentation: 'https://actora.codes/docs/mcp',
  })
})

// ── 动态客户端注册 ────────────────────────────────────────────────────────

oauthRouter.post('/oauth/register', async (req: Request, res: Response) => {
  if (!registerAllowed(req.ip ?? 'unknown')) {
    oauthError(res, 429, 'temporarily_unavailable', 'Too many registrations, retry later')
    return
  }
  const clientName = String(req.body?.client_name ?? '').trim()
  const redirectUris = Array.isArray(req.body?.redirect_uris)
    ? req.body.redirect_uris.map((u: unknown) => String(u))
    : typeof req.body?.redirect_uris === 'string'
      ? [String(req.body.redirect_uris)]
      : []

  if (!clientName || clientName.length > 64) {
    oauthError(res, 400, 'invalid_client_metadata', 'client_name is required (max 64 chars)')
    return
  }
  if (redirectUris.length === 0 || redirectUris.length > 5) {
    oauthError(res, 400, 'invalid_redirect_uri', 'redirect_uris must contain 1-5 entries')
    return
  }
  if (redirectUris.some((u: string) => !isValidRedirectUri(u))) {
    oauthError(res, 400, 'invalid_redirect_uri', 'redirect_uris must be https (or localhost http) URLs without fragment')
    return
  }
  const authMethod = String(req.body?.token_endpoint_auth_method ?? 'none')
  if (authMethod !== 'none') {
    oauthError(res, 400, 'invalid_client_metadata', 'only public clients (token_endpoint_auth_method=none) are supported')
    return
  }

  const clientId = `actc_${randomToken(16)}`
  await getPool().query(
    `INSERT INTO oauth_clients (client_id, client_name, redirect_uris, token_endpoint_auth_method)
     VALUES ($1, $2, $3, 'none')`,
    [clientId, clientName, redirectUris]
  )

  res.status(201).json({
    client_id: clientId,
    client_name: clientName,
    redirect_uris: redirectUris,
    token_endpoint_auth_method: 'none',
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    client_id_issued_at: Math.floor(Date.now() / 1000),
  })
})

// ── 授权 ──────────────────────────────────────────────────────────────────

oauthRouter.get('/oauth/authorize', async (req: Request, res: Response) => {
  const q = req.query as Record<string, string | undefined>
  const clientId = q.client_id ?? ''
  const redirectUri = q.redirect_uri ?? ''
  const state = q.state
  const responseType = q.response_type ?? 'code'
  const codeChallenge = q.code_challenge ?? ''
  const codeChallengeMethod = q.code_challenge_method ?? ''

  if (!clientId || !redirectUri) {
    oauthError(res, 400, 'invalid_request', 'client_id and redirect_uri are required')
    return
  }

  const client = await loadClient(clientId)
  if (!client || client.disabled_at) {
    oauthError(res, 400, 'unauthorized_client', 'Unknown or disabled client')
    return
  }
  // 未注册的 redirect_uri 一律不回跳（避免开放重定向），直接 400。
  if (!client.redirect_uris.includes(redirectUri)) {
    oauthError(res, 400, 'invalid_request', 'redirect_uri is not registered for this client')
    return
  }
  if (responseType !== 'code') {
    res.redirect(302, redirectWithError(redirectUri, 'unsupported_response_type', 'only response_type=code is supported', state))
    return
  }
  if (codeChallengeMethod !== 'S256' || !codeChallenge) {
    res.redirect(302, redirectWithError(redirectUri, 'invalid_request', 'PKCE with code_challenge_method=S256 is required', state))
    return
  }

  const scopes = parseScopeList(q.scope)
  if (!scopes) {
    res.redirect(302, redirectWithError(redirectUri, 'invalid_scope', 'supported scopes: mcp:read mcp:write', state))
    return
  }

  // 同意页 request_id：自包含签名串，10 分钟内有效，无需落库。
  const requestId = jwt.sign(
    {
      client_id: clientId,
      client_name: client.client_name,
      redirect_uri: redirectUri,
      scope: scopes.join(' '),
      state: state ?? null,
      code_challenge: codeChallenge,
      resource: q.resource ?? null,
    },
    config.jwtSecret,
    { expiresIn: AUTH_REQUEST_TTL_SEC }
  )

  const consent = new URL(config.oauthConsentUrl)
  consent.searchParams.set('request_id', requestId)
  consent.searchParams.set('client_name', client.client_name)
  consent.searchParams.set('scope', scopes.join(' '))
  res.redirect(302, consent.toString())
})

oauthRouter.post('/oauth/authorize/approve', express.json(), authMiddleware, async (req: Request, res: Response) => {
  const requestId = String(req.body?.request_id ?? '')
  const decision = String(req.body?.decision ?? '')
  if (!requestId) {
    oauthError(res, 400, 'invalid_request', 'request_id is required')
    return
  }

  let payload: Record<string, unknown>
  try {
    payload = jwt.verify(requestId, config.jwtSecret) as Record<string, unknown>
  } catch {
    oauthError(res, 400, 'invalid_request', 'request_id is invalid or expired')
    return
  }

  const clientId = String(payload.client_id ?? '')
  const redirectUri = String(payload.redirect_uri ?? '')
  const state = payload.state ? String(payload.state) : undefined
  const client = await loadClient(clientId)
  if (!client || client.disabled_at || !client.redirect_uris.includes(redirectUri)) {
    oauthError(res, 400, 'invalid_request', 'Authorization request no longer valid')
    return
  }

  if (decision !== 'allow') {
    res.json({ redirect_url: redirectWithError(redirectUri, 'access_denied', 'The user denied the request', state) })
    return
  }

  const tenant = req.tenant!
  const code = randomToken(32)
  await getPool().query(
    `INSERT INTO oauth_auth_codes
       (code_hash, client_id, tenant_id, redirect_uri, scope, code_challenge, resource, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, NOW() + ($8 || ' seconds')::interval)`,
    [
      sha256Hex(code),
      clientId,
      tenant.id,
      redirectUri,
      String(payload.scope ?? ''),
      String(payload.code_challenge ?? ''),
      payload.resource ? String(payload.resource) : null,
      String(AUTH_CODE_TTL_SEC),
    ]
  )

  const target = new URL(redirectUri)
  target.searchParams.set('code', code)
  if (state) target.searchParams.set('state', state)
  res.json({ redirect_url: target.toString() })
})

// ── 令牌端点 ──────────────────────────────────────────────────────────────

async function issueTokens(params: {
  clientId: string
  tenantId: string
  walletAddress: string
  scope: string
  familyId?: string
}): Promise<{ access_token: string; token_type: 'Bearer'; expires_in: number; refresh_token: string; scope: string }> {
  const jti = randomToken(16)
  const accessToken = signSessionToken(
    { tenantId: params.tenantId, walletAddress: params.walletAddress },
    config.oauthAccessTtlSec,
    { aud: params.clientId, scope: params.scope, jti }
  )

  const refreshToken = randomToken(32)
  await getPool().query(
    `INSERT INTO oauth_refresh_tokens (token_hash, family_id, client_id, tenant_id, scope, expires_at)
     VALUES ($1, COALESCE($2::uuid, gen_random_uuid()), $3, $4, $5, NOW() + ($6 || ' seconds')::interval)`,
    [sha256Hex(refreshToken), params.familyId ?? null, params.clientId, params.tenantId, params.scope, String(config.oauthRefreshTtlSec)]
  )

  return {
    access_token: accessToken,
    token_type: 'Bearer',
    expires_in: config.oauthAccessTtlSec,
    refresh_token: refreshToken,
    scope: params.scope,
  }
}

oauthRouter.post('/oauth/token', express.urlencoded({ extended: false }), async (req: Request, res: Response) => {
  const grantType = String(req.body?.grant_type ?? '')

  if (grantType === 'authorization_code') {
    const code = String(req.body?.code ?? '')
    const clientId = String(req.body?.client_id ?? '')
    const redirectUri = String(req.body?.redirect_uri ?? '')
    const verifier = String(req.body?.code_verifier ?? '')
    if (!code || !clientId || !redirectUri || !verifier) {
      oauthError(res, 400, 'invalid_request', 'code, client_id, redirect_uri and code_verifier are required')
      return
    }

    const { rows } = await getPool().query(
      `SELECT c.code_hash, c.client_id, c.tenant_id, c.redirect_uri, c.scope,
              c.code_challenge, c.expires_at, c.consumed_at, t.wallet_address
         FROM oauth_auth_codes c
         JOIN tenants t ON t.id = c.tenant_id
        WHERE c.code_hash = $1`,
      [sha256Hex(code)]
    )
    const row = rows[0]
    if (!row) {
      oauthError(res, 400, 'invalid_grant', 'Authorization code not found')
      return
    }
    if (row.consumed_at) {
      // 授权码复用：视为泄漏，撤销该租户在该 client 下的全部 refresh token。
      await getPool().query(
        `UPDATE oauth_refresh_tokens SET revoked_at = NOW()
          WHERE client_id = $1 AND tenant_id = $2 AND revoked_at IS NULL`,
        [row.client_id, row.tenant_id]
      )
      oauthError(res, 400, 'invalid_grant', 'Authorization code already used')
      return
    }
    if (new Date(row.expires_at).getTime() <= Date.now()) {
      oauthError(res, 400, 'invalid_grant', 'Authorization code expired')
      return
    }
    if (row.client_id !== clientId || row.redirect_uri !== redirectUri) {
      oauthError(res, 400, 'invalid_grant', 'client_id or redirect_uri mismatch')
      return
    }
    if (!verifyPkce(verifier, String(row.code_challenge))) {
      oauthError(res, 400, 'invalid_grant', 'PKCE verification failed')
      return
    }

    const consumed = await getPool().query(
      `UPDATE oauth_auth_codes SET consumed_at = NOW()
        WHERE code_hash = $1 AND consumed_at IS NULL`,
      [row.code_hash]
    )
    if (consumed.rowCount === 0) {
      oauthError(res, 400, 'invalid_grant', 'Authorization code already used')
      return
    }

    const tokens = await issueTokens({
      clientId,
      tenantId: row.tenant_id,
      walletAddress: row.wallet_address,
      scope: row.scope,
    })
    res.json(tokens)
    return
  }

  if (grantType === 'refresh_token') {
    const refreshToken = String(req.body?.refresh_token ?? '')
    const clientId = String(req.body?.client_id ?? '')
    if (!refreshToken || !clientId) {
      oauthError(res, 400, 'invalid_request', 'refresh_token and client_id are required')
      return
    }

    const { rows } = await getPool().query(
      `SELECT r.token_hash, r.family_id, r.client_id, r.tenant_id, r.scope, r.expires_at, r.revoked_at,
              t.wallet_address
         FROM oauth_refresh_tokens r
         JOIN tenants t ON t.id = r.tenant_id
        WHERE r.token_hash = $1`,
      [sha256Hex(refreshToken)]
    )
    const row = rows[0]
    if (!row || row.client_id !== clientId) {
      oauthError(res, 400, 'invalid_grant', 'Refresh token not found')
      return
    }
    if (row.revoked_at) {
      // 已轮换的旧 token 被再次使用 → 判定泄漏，整族撤销。
      await getPool().query(
        `UPDATE oauth_refresh_tokens SET revoked_at = NOW()
          WHERE family_id = $1 AND revoked_at IS NULL`,
        [row.family_id]
      )
      oauthError(res, 400, 'invalid_grant', 'Refresh token already used')
      return
    }
    if (new Date(row.expires_at).getTime() <= Date.now()) {
      oauthError(res, 400, 'invalid_grant', 'Refresh token expired')
      return
    }

    const rotated = await getPool().query(
      `UPDATE oauth_refresh_tokens SET revoked_at = NOW()
        WHERE token_hash = $1 AND revoked_at IS NULL`,
      [row.token_hash]
    )
    if (rotated.rowCount === 0) {
      oauthError(res, 400, 'invalid_grant', 'Refresh token already used')
      return
    }

    const tokens = await issueTokens({
      clientId,
      tenantId: row.tenant_id,
      walletAddress: row.wallet_address,
      scope: row.scope,
      familyId: row.family_id,
    })
    res.json(tokens)
    return
  }

  oauthError(res, 400, 'unsupported_grant_type', 'supported: authorization_code, refresh_token')
})

// ── 撤销 ──────────────────────────────────────────────────────────────────

oauthRouter.post('/oauth/revoke', express.urlencoded({ extended: false }), async (req: Request, res: Response) => {
  const token = String(req.body?.token ?? '')
  if (!token) {
    oauthError(res, 400, 'invalid_request', 'token is required')
    return
  }

  // refresh token：撤销整族（该次授权派生的所有令牌）。
  const { rows } = await getPool().query(
    `SELECT family_id FROM oauth_refresh_tokens WHERE token_hash = $1`,
    [sha256Hex(token)]
  )
  if (rows[0]) {
    await getPool().query(
      `UPDATE oauth_refresh_tokens SET revoked_at = NOW()
        WHERE family_id = $1 AND revoked_at IS NULL`,
      [rows[0].family_id]
    )
    res.json({})
    return
  }

  // access token：登记 jti 到黑名单，过期后由清理任务删除。
  const decoded = jwt.decode(token) as { jti?: string; aud?: string; exp?: number } | null
  if (decoded?.jti) {
    const exp = decoded.exp ? new Date(decoded.exp * 1000) : new Date(Date.now() + config.oauthAccessTtlSec * 1000)
    await getPool().query(
      `INSERT INTO oauth_revoked_jti (jti, client_id, expires_at)
       VALUES ($1, $2, $3) ON CONFLICT (jti) DO NOTHING`,
      [decoded.jti, decoded.aud ?? null, exp]
    )
  }

  // RFC 7009：未知 token 也返回 200，避免探测。
  res.json({})
})

/** 供 /mcp/oauth 判断 access token 是否已被提前撤销。 */
export async function isJtiRevoked(jti: string): Promise<boolean> {
  const { rows } = await getPool().query(
    `SELECT 1 FROM oauth_revoked_jti WHERE jti = $1`,
    [jti]
  )
  return rows.length > 0
}

/** 供 mcp 入口按 scope 判定：写工具必须显式持有 mcp:write。 */
export function allowsWrite(scopeClaim: unknown): boolean {
  return hasScope(scopesFromClaims(scopeClaim), SCOPE_WRITE)
}
