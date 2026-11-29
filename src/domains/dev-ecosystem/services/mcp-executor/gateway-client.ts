// ---------------------------------------------------------------------------
// Actora Gateway — MCP executor gateway API client
// ---------------------------------------------------------------------------
// Conversation / task / tenant tools call back into this gateway's own REST
// API (loopback), carrying the caller's JWT.
// ---------------------------------------------------------------------------

import jwt from 'jsonwebtoken'
import { config } from '../../../../config'

// 回环 REST 基址：主站指向自身；actora-u3 指向主站（见 GATEWAY_INTERNAL_URL）。
export const gatewayApiBase = `${config.internalGatewayUrl}/api/v1`

/** Resolve tenant auth from MCP args. R14: conversation/task tools accept ONLY
 * `access_token` (registered-user JWT). B-end `api_key` (actora_...) is rejected —
 * B-end keys are limited to the REST chat service. */
export function gatewayAuthHeaders(args: Record<string, unknown>): { headers: Record<string, string>; error?: string } {
  const token = args.access_token as string | undefined
  if (!token) {
    return { headers: {}, error: 'access_token (registered-user JWT) is required for this tool' }
  }
  return {
    headers: { Authorization: `Bearer ${token}` },
  }
}

/** 从注册用户 JWT 取钱包地址；按次付费的 payer 就是它。 */
export function walletFromAccessToken(token: unknown): string | null {
  if (typeof token !== 'string' || !token) return null
  try {
    const claims = jwt.verify(token, config.jwtSecret) as Record<string, unknown>
    return typeof claims.walletAddress === 'string' ? claims.walletAddress : null
  } catch {
    return null
  }
}

/** POST to a gateway endpoint with JSON body; returns parsed JSON or {error}. */
export async function gatewayPost(path: string, auth: Record<string, string>, body: Record<string, unknown>): Promise<unknown> {
  const res = await fetch(`${gatewayApiBase}${path}`, {
    method: 'POST',
    headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  if (!res.ok) {
    let detail = ''
    try { detail = await res.text() } catch {}
    return { error: `HTTP ${res.status}`, detail: detail.slice(0, 2000), code: undefined }
  }
  return res.json()
}

/** GET a gateway endpoint; returns parsed JSON or {error}. */
export async function gatewayGet(path: string, auth: Record<string, string>): Promise<unknown> {
  const res = await fetch(`${gatewayApiBase}${path}`, { headers: auth })
  if (!res.ok) {
    let detail = ''
    try { detail = await res.text() } catch {}
    return { error: `HTTP ${res.status}`, detail: detail.slice(0, 2000) }
  }
  return res.json()
}

/** DELETE a gateway endpoint; returns parsed JSON or {error}. */
export async function gatewayDelete(path: string, auth: Record<string, string>): Promise<unknown> {
  const res = await fetch(`${gatewayApiBase}${path}`, { method: 'DELETE', headers: auth })
  if (!res.ok) {
    let detail = ''
    try { detail = await res.text() } catch {}
    return { error: `HTTP ${res.status}`, detail: detail.slice(0, 2000) }
  }
  return res.json()
}

/** PATCH a gateway endpoint; returns parsed JSON or {error}. */
export async function gatewayPatch(path: string, auth: Record<string, string>, body: Record<string, unknown>): Promise<unknown> {
  const res = await fetch(`${gatewayApiBase}${path}`, {
    method: 'PATCH',
    headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  if (!res.ok) {
    let detail = ''
    try { detail = await res.text() } catch {}
    return { error: `HTTP ${res.status}`, detail: detail.slice(0, 2000) }
  }
  return res.json()
}

/** PUT a gateway endpoint with JSON body; returns parsed JSON or {error}. */
export async function gatewayPut(path: string, auth: Record<string, string>, body: Record<string, unknown>): Promise<unknown> {
  const res = await fetch(`${gatewayApiBase}${path}`, {
    method: 'PUT',
    headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  if (!res.ok) {
    let detail = ''
    try { detail = await res.text() } catch {}
    return { error: `HTTP ${res.status}`, detail: detail.slice(0, 2000) }
  }
  return res.json()
}
