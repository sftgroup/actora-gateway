// ---------------------------------------------------------------------------
// Actora Gateway — OAuth 2.0 helpers (PKCE / scope / opaque tokens)
// ---------------------------------------------------------------------------
// 纯函数集合，便于单测；不直接访问数据库或 Express。
// 约定：
//   - access token 沿用现有 HS256 JWT（payload 增加 aud / scope / jti）；
//   - 授权码、refresh token 是不透明随机串，库里只存 SHA-256。
// ---------------------------------------------------------------------------

import crypto from 'crypto'

export const SCOPE_READ = 'mcp:read'
export const SCOPE_WRITE = 'mcp:write'
export const SCOPES = [SCOPE_READ, SCOPE_WRITE] as const
export type OAuthScope = (typeof SCOPES)[number]

/** 授权码有效期（秒）：一次性 + 极短，降低拦截窗口。 */
export const AUTH_CODE_TTL_SEC = 60
/** 同意页 request_id 有效期（秒）。 */
export const AUTH_REQUEST_TTL_SEC = 600

export function sha256Hex(input: string): string {
  return crypto.createHash('sha256').update(input).digest('hex')
}

/** URL-safe 随机串（默认 32 字节 → 43 字符）。 */
export function randomToken(bytes = 32): string {
  return crypto.randomBytes(bytes).toString('base64url')
}

/** RFC 7636 S256：BASE64URL(SHA256(ASCII(code_verifier)))。 */
export function pkceChallenge(verifier: string): string {
  return crypto.createHash('sha256').update(verifier).digest('base64url')
}

/** 定长比较，避免 PKCE 校验被时序侧信道利用。 */
export function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a)
  const bb = Buffer.from(b)
  if (ba.length !== bb.length) return false
  return crypto.timingSafeEqual(ba, bb)
}

export function verifyPkce(verifier: string, challenge: string): boolean {
  if (!verifier || !challenge) return false
  return safeEqual(pkceChallenge(verifier), challenge)
}

/**
 * 解析 scope 字符串。空值 → 默认全部 scope；含未知 scope → null（调用方回
 * invalid_scope），不静默裁剪，避免客户端误以为拿到了请求的权限。
 */
export function parseScopeList(raw: string | undefined | null): string[] | null {
  const items = String(raw ?? '')
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter(Boolean)
  if (items.length === 0) return [...SCOPES]
  const unknown = items.filter((s) => !SCOPES.includes(s as OAuthScope))
  if (unknown.length > 0) return null
  return Array.from(new Set(items))
}

/** JWT 里的 scope 声明 → 数组；缺省视为全量（网页登录发的老令牌）。 */
export function scopesFromClaims(claim: unknown): string[] {
  if (typeof claim !== 'string' || claim.trim() === '') return [...SCOPES]
  return claim.split(/\s+/).filter(Boolean)
}

export function hasScope(scopes: string[], required: OAuthScope): boolean {
  return scopes.includes(required)
}

/** 写工具需要 mcp:write；读工具需要 mcp:read。 */
export function requiredScopeFor(readOnly: boolean): OAuthScope {
  return readOnly ? SCOPE_READ : SCOPE_WRITE
}

/**
 * redirect_uri 校验：
 *   - 必须能被 URL 解析且带协议；
 *   - 生产只允许 https；http 仅允许 loopback（本地调试）。
 * 不做「前缀匹配」，注册时与实际请求必须完全相等。
 */
export function isValidRedirectUri(uri: string): boolean {
  let u: URL
  try {
    u = new URL(uri)
  } catch {
    return false
  }
  if (u.hash) return false
  if (u.protocol === 'https:') return true
  if (u.protocol === 'http:') {
    const host = u.hostname
    return host === 'localhost' || host === '127.0.0.1' || host === '::1'
  }
  return false
}
