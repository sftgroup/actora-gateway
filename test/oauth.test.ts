// ---------------------------------------------------------------------------
// OAuth 2.0 authorization server + /mcp/oauth entry
// ---------------------------------------------------------------------------
// 覆盖：元数据端点、动态注册、PKCE 授权码流程、code 复用、refresh 轮换与
// 泄漏检测、scope 收窄（401 挑战 / 403 insufficient_scope）、jti 撤销。
// 数据库用内存假实现，只解释本组路由实际发出的 SQL。
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest'
import express from 'express'
import request from 'supertest'
import jwt from 'jsonwebtoken'
import { randomUUID } from 'crypto'
import { readFileSync } from 'fs'

process.env.OAUTH_ENABLED = 'true'
process.env.OAUTH_ISSUER = 'https://actora.codes'
process.env.OAUTH_CONSENT_URL = 'https://actora.codes/oauth/consent'

const TENANT = {
  id: '11111111-1111-4111-8111-111111111111',
  wallet_address: '0xabc0000000000000000000000000000000000001',
}

interface ClientRow {
  client_id: string
  client_name: string
  redirect_uris: string[]
  disabled_at: Date | null
}

interface CodeRow {
  code_hash: string
  client_id: string
  tenant_id: string
  redirect_uri: string
  scope: string
  code_challenge: string
  resource: string | null
  expires_at: Date
  consumed_at: Date | null
}

interface RefreshRow {
  token_hash: string
  family_id: string
  client_id: string
  tenant_id: string
  scope: string
  expires_at: Date
  revoked_at: Date | null
}

const db = {
  clients: new Map<string, ClientRow>(),
  codes: new Map<string, CodeRow>(),
  refresh: new Map<string, RefreshRow>(),
  revokedJti: new Set<string>(),
}

const secondsFromNow = (ttl: unknown) => new Date(Date.now() + Number(ttl) * 1000)

const queryMock = vi.fn(async (rawSql: string, params: unknown[] = []) => {
  const sql = rawSql.replace(/\s+/g, ' ').trim()
  const p = params as any[]

  if (sql.startsWith('SELECT client_id, client_name, redirect_uris, disabled_at FROM oauth_clients')) {
    const row = db.clients.get(p[0])
    return { rows: row ? [row] : [], rowCount: row ? 1 : 0 }
  }
  if (sql.startsWith('INSERT INTO oauth_clients')) {
    db.clients.set(p[0], { client_id: p[0], client_name: p[1], redirect_uris: p[2], disabled_at: null })
    return { rows: [], rowCount: 1 }
  }
  if (sql.startsWith('INSERT INTO oauth_auth_codes')) {
    db.codes.set(p[0], {
      code_hash: p[0],
      client_id: p[1],
      tenant_id: p[2],
      redirect_uri: p[3],
      scope: p[4],
      code_challenge: p[5],
      resource: p[6],
      expires_at: secondsFromNow(p[7]),
      consumed_at: null,
    })
    return { rows: [], rowCount: 1 }
  }
  if (sql.startsWith('SELECT c.code_hash')) {
    const row = db.codes.get(p[0])
    return { rows: row ? [{ ...row, wallet_address: TENANT.wallet_address }] : [], rowCount: row ? 1 : 0 }
  }
  if (sql.startsWith('UPDATE oauth_auth_codes SET consumed_at = NOW()')) {
    const row = db.codes.get(p[0])
    if (!row || row.consumed_at) return { rows: [], rowCount: 0 }
    row.consumed_at = new Date()
    return { rows: [], rowCount: 1 }
  }
  if (sql.startsWith('INSERT INTO oauth_refresh_tokens')) {
    db.refresh.set(p[0], {
      token_hash: p[0],
      family_id: p[1] ?? randomUUID(),
      client_id: p[2],
      tenant_id: p[3],
      scope: p[4],
      expires_at: secondsFromNow(p[5]),
      revoked_at: null,
    })
    return { rows: [], rowCount: 1 }
  }
  if (sql.startsWith('SELECT r.token_hash')) {
    const row = db.refresh.get(p[0])
    return { rows: row ? [{ ...row, wallet_address: TENANT.wallet_address }] : [], rowCount: row ? 1 : 0 }
  }
  if (sql.startsWith('UPDATE oauth_refresh_tokens SET revoked_at = NOW() WHERE client_id')) {
    let count = 0
    for (const row of db.refresh.values()) {
      if (row.client_id === p[0] && row.tenant_id === p[1] && !row.revoked_at) {
        row.revoked_at = new Date()
        count += 1
      }
    }
    return { rows: [], rowCount: count }
  }
  if (sql.startsWith('UPDATE oauth_refresh_tokens SET revoked_at = NOW() WHERE family_id')) {
    let count = 0
    for (const row of db.refresh.values()) {
      if (row.family_id === p[0] && !row.revoked_at) {
        row.revoked_at = new Date()
        count += 1
      }
    }
    return { rows: [], rowCount: count }
  }
  if (sql.startsWith('UPDATE oauth_refresh_tokens SET revoked_at = NOW() WHERE token_hash')) {
    const row = db.refresh.get(p[0])
    if (!row || row.revoked_at) return { rows: [], rowCount: 0 }
    row.revoked_at = new Date()
    return { rows: [], rowCount: 1 }
  }
  if (sql.startsWith('SELECT family_id FROM oauth_refresh_tokens')) {
    const row = db.refresh.get(p[0])
    return { rows: row ? [{ family_id: row.family_id }] : [], rowCount: row ? 1 : 0 }
  }
  if (sql.startsWith('INSERT INTO oauth_revoked_jti')) {
    db.revokedJti.add(p[0])
    return { rows: [], rowCount: 1 }
  }
  if (sql.startsWith('SELECT 1 FROM oauth_revoked_jti')) {
    return { rows: db.revokedJti.has(p[0]) ? [{ '?column?': 1 }] : [], rowCount: 0 }
  }
  if (sql.includes('FROM tenants t')) {
    return {
      rows: [{
        id: TENANT.id,
        wallet_address: TENANT.wallet_address,
        status: 'active',
        quota_daily: 1000,
        quota_used: 0,
        rate_limit_rpm: 60,
        max_concurrent: 2,
      }],
      rowCount: 1,
    }
  }

  throw new Error(`unexpected SQL: ${sql}`)
})

vi.mock('../src/lib/db', () => ({ getPool: () => ({ query: queryMock }) }))

const { config } = await import('../src/config')
const { default: mcpRouter } = await import('../src/routes/mcp')
const { wellKnownRouter, oauthRouter } = await import('../src/routes/oauth')
const { pkceChallenge, randomToken } = await import('../src/lib/oauth')

const app = express()
app.use(express.json())
app.use(wellKnownRouter)
app.use(oauthRouter)
app.use('/mcp', mcpRouter)

const REDIRECT_URI = 'https://client.example/callback'

/** 共用客户端：注册端点有 10 次/分钟限流，流程测试复用同一个 client。 */
let sharedClientId = ''

const userToken = () => jwt.sign({ tenantId: TENANT.id, walletAddress: TENANT.wallet_address }, config.jwtSecret)

async function registerClient(name = 'Test Client'): Promise<string> {
  const res = await request(app)
    .post('/oauth/register')
    .send({ client_name: name, redirect_uris: [REDIRECT_URI], token_endpoint_auth_method: 'none' })
  expect(res.status).toBe(201)
  return res.body.client_id as string
}

async function authorizeAndApprove(clientId: string, scope: string) {
  const verifier = randomToken(32)
  const challenge = pkceChallenge(verifier)
  const authRes = await request(app)
    .get('/oauth/authorize')
    .query({
      client_id: clientId,
      redirect_uri: REDIRECT_URI,
      response_type: 'code',
      scope,
      state: 'st-123',
      code_challenge: challenge,
      code_challenge_method: 'S256',
    })
  expect(authRes.status).toBe(302)

  const consentUrl = new URL(authRes.headers.location)
  const requestId = consentUrl.searchParams.get('request_id')
  expect(requestId).toBeTruthy()

  const approveRes = await request(app)
    .post('/oauth/authorize/approve')
    .set('Authorization', `Bearer ${userToken()}`)
    .send({ request_id: requestId, decision: 'allow' })
  expect(approveRes.status).toBe(200)

  const redirectUrl = new URL(approveRes.body.redirect_url)
  expect(redirectUrl.origin + redirectUrl.pathname).toBe(REDIRECT_URI)
  expect(redirectUrl.searchParams.get('state')).toBe('st-123')
  return { verifier, code: redirectUrl.searchParams.get('code') as string }
}

async function exchangeCode(clientId: string, code: string, verifier: string) {
  return request(app)
    .post('/oauth/token')
    .type('form')
    .send({ grant_type: 'authorization_code', code, client_id: clientId, redirect_uri: REDIRECT_URI, code_verifier: verifier })
}

beforeAll(async () => {
  // 注册一次，避免触发注册端点每分钟 10 次的限流。
  sharedClientId = await registerClient('Bootstrap Client')
})

beforeEach(() => {
  db.codes.clear()
  db.refresh.clear()
  db.revokedJti.clear()
})

describe('OAuth metadata', () => {
  it('publishes protected-resource metadata pointing at /mcp/oauth', async () => {
    const res = await request(app).get('/.well-known/oauth-protected-resource')
    expect(res.status).toBe(200)
    expect(res.body.resource).toBe('https://actora.codes/mcp/oauth')
    expect(res.body.authorization_servers).toEqual(['https://actora.codes'])
    expect(res.body.scopes_supported).toEqual(['mcp:read', 'mcp:write'])
  })

  it('publishes authorization-server metadata with PKCE S256', async () => {
    const res = await request(app).get('/.well-known/oauth-authorization-server')
    expect(res.status).toBe(200)
    expect(res.body.authorization_endpoint).toBe('https://actora.codes/oauth/authorize')
    expect(res.body.token_endpoint).toBe('https://actora.codes/oauth/token')
    expect(res.body.registration_endpoint).toBe('https://actora.codes/oauth/register')
    expect(res.body.code_challenge_methods_supported).toEqual(['S256'])
    expect(res.body.token_endpoint_auth_methods_supported).toEqual(['none'])
  })
})

describe('dynamic client registration', () => {
  it('rejects non-https and fragment redirect URIs', async () => {
    const plain = await request(app)
      .post('/oauth/register')
      .send({ client_name: 'Bad', redirect_uris: ['http://client.example/cb'] })
    expect(plain.status).toBe(400)
    expect(plain.body.error).toBe('invalid_redirect_uri')

    const fragment = await request(app)
      .post('/oauth/register')
      .send({ client_name: 'Bad', redirect_uris: ['https://client.example/cb#frag'] })
    expect(fragment.status).toBe(400)
    expect(fragment.body.error).toBe('invalid_redirect_uri')
  })

  it('rejects confidential clients (only public clients supported)', async () => {
    const res = await request(app)
      .post('/oauth/register')
      .send({ client_name: 'Confidential', redirect_uris: [REDIRECT_URI], token_endpoint_auth_method: 'client_secret_basic' })
    expect(res.status).toBe(400)
    expect(res.body.error).toBe('invalid_client_metadata')
  })
})

describe('authorization code flow', () => {
  it('refuses to redirect for unregistered redirect_uri (no open redirect)', async () => {
    const res = await request(app)
      .get('/oauth/authorize')
      .query({ client_id: sharedClientId, redirect_uri: 'https://evil.example/cb', response_type: 'code', code_challenge: 'x', code_challenge_method: 'S256' })
    expect(res.status).toBe(400)
    expect(res.headers.location).toBeUndefined()
  })

  it('redirects to the consent page with a signed request_id', async () => {
    const res = await request(app)
      .get('/oauth/authorize')
      .query({
        client_id: sharedClientId,
        redirect_uri: REDIRECT_URI,
        response_type: 'code',
        scope: 'mcp:read',
        code_challenge: pkceChallenge(randomToken(32)),
        code_challenge_method: 'S256',
      })
    expect(res.status).toBe(302)
    const consent = new URL(res.headers.location)
    expect(`${consent.origin}${consent.pathname}`).toBe('https://actora.codes/oauth/consent')
    expect(consent.searchParams.get('client_name')).toBe('Bootstrap Client')
    expect(consent.searchParams.get('scope')).toBe('mcp:read')
  })

  it('exchanges a code for aud/scope-bound tokens', async () => {
    const { verifier, code } = await authorizeAndApprove(sharedClientId, 'mcp:read mcp:write')
    const res = await exchangeCode(sharedClientId, code, verifier)
    expect(res.status).toBe(200)
    expect(res.body.token_type).toBe('Bearer')

    const claims = jwt.decode(res.body.access_token) as Record<string, unknown>
    expect(claims.aud).toBe(sharedClientId)
    expect(claims.scope).toBe('mcp:read mcp:write')
    expect(claims.tenantId).toBe(TENANT.id)
    expect(typeof claims.jti).toBe('string')
    expect(res.body.refresh_token).toBeTruthy()
  })

  it('rejects a wrong PKCE verifier', async () => {
    const { code } = await authorizeAndApprove(sharedClientId, 'mcp:read')
    const res = await exchangeCode(sharedClientId, code, randomToken(32))
    expect(res.status).toBe(400)
    expect(res.body.error).toBe('invalid_grant')
  })

  it('invalidates the code on reuse', async () => {
    const { verifier, code } = await authorizeAndApprove(sharedClientId, 'mcp:read')
    expect((await exchangeCode(sharedClientId, code, verifier)).status).toBe(200)

    const replay = await exchangeCode(sharedClientId, code, verifier)
    expect(replay.status).toBe(400)
    expect(replay.body.error).toBe('invalid_grant')
  })
})

describe('refresh tokens', () => {
  it('rotates and revokes the whole family when a used token is replayed', async () => {
    const { verifier, code } = await authorizeAndApprove(sharedClientId, 'mcp:read')
    const first = await exchangeCode(sharedClientId, code, verifier)

    const rotated = await request(app)
      .post('/oauth/token')
      .type('form')
      .send({ grant_type: 'refresh_token', refresh_token: first.body.refresh_token, client_id: sharedClientId })
    expect(rotated.status).toBe(200)
    expect(rotated.body.refresh_token).not.toBe(first.body.refresh_token)

    // 旧 token 再次使用 → 判定泄漏，整族撤销。
    const replay = await request(app)
      .post('/oauth/token')
      .type('form')
      .send({ grant_type: 'refresh_token', refresh_token: first.body.refresh_token, client_id: sharedClientId })
    expect(replay.status).toBe(400)
    expect(replay.body.error).toBe('invalid_grant')

    // 轮换出的新 token 也已被整族撤销。
    const after = await request(app)
      .post('/oauth/token')
      .type('form')
      .send({ grant_type: 'refresh_token', refresh_token: rotated.body.refresh_token, client_id: sharedClientId })
    expect(after.status).toBe(400)
    expect(after.body.error).toBe('invalid_grant')
  })
})

describe('/mcp/oauth entry', () => {
  const callTool = (tool: string, token?: string) => {
    const req = request(app)
      .post('/mcp/oauth')
      .send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: tool, arguments: {} } })
    return token ? req.set('Authorization', `Bearer ${token}`) : req
  }

  const listTools = (token?: string) => {
    const req = request(app)
      .post('/mcp/oauth')
      .send({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
    return token ? req.set('Authorization', `Bearer ${token}`) : req
  }

  const initialize = (token?: string, path = '/mcp/oauth') => {
    const req = request(app)
      .post(path)
      .send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })
    return token ? req.set('Authorization', `Bearer ${token}`) : req
  }

  it('challenges anonymous requests at initialize with resource metadata', async () => {
    const res = await initialize()
    expect(res.status).toBe(401)
    expect(res.headers['www-authenticate']).toContain('resource_metadata="https://actora.codes/.well-known/oauth-protected-resource"')
  })

  it('challenges anonymous write calls with resource metadata', async () => {
    const res = await callTool('actora_identity_register')
    expect(res.status).toBe(401)
    expect(res.headers['www-authenticate']).toContain('resource_metadata="https://actora.codes/.well-known/oauth-protected-resource"')
  })

  it('rejects read-scoped tokens on write tools with 403 insufficient_scope', async () => {
    const token = jwt.sign({ tenantId: TENANT.id, walletAddress: TENANT.wallet_address, scope: 'mcp:read', jti: 'j-read' }, config.jwtSecret)
    const res = await callTool('actora_identity_register', token)
    expect(res.status).toBe(403)
    expect(res.headers['www-authenticate']).toContain('error="insufficient_scope"')
    expect(res.headers['www-authenticate']).toContain('scope="mcp:write"')
  })

  it('allows write scopes through to the tool', async () => {
    const token = jwt.sign({ tenantId: TENANT.id, walletAddress: TENANT.wallet_address, scope: 'mcp:read mcp:write', jti: 'j-write' }, config.jwtSecret)
    const res = await callTool('actora_identity_register', token)
    expect(res.status).toBe(200)
    expect(res.body.jsonrpc).toBe('2.0')
  })

  it('lets authenticated clients discover tools', async () => {
    const token = jwt.sign({ tenantId: TENANT.id, walletAddress: TENANT.wallet_address, scope: 'mcp:read', jti: 'j-list' }, config.jwtSecret)
    const res = await listTools(token)
    expect(res.status).toBe(200)
    expect(res.body.result.tools.length).toBeGreaterThan(0)
  })

  it('challenges anonymous tool discovery too', async () => {
    const res = await listTools()
    expect(res.status).toBe(401)
    expect(res.headers['www-authenticate']).toContain('resource_metadata=')
  })

  it('keeps /mcp and /mcp/platform anonymous read-only', async () => {
    for (const path of ['/mcp', '/mcp/platform']) {
      const init = await initialize(undefined, path)
      expect(init.status).toBe(200)
      const list = await request(app).post(path).send({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
      expect(list.status).toBe(200)
      expect(list.body.result.tools.length).toBeGreaterThan(0)
    }
  })

  it('rejects revoked access tokens', async () => {
    const token = jwt.sign({ tenantId: TENANT.id, walletAddress: TENANT.wallet_address, scope: 'mcp:read mcp:write', jti: 'j-revoked' }, config.jwtSecret)
    const revoke = await request(app)
      .post('/oauth/revoke')
      .type('form')
      .send({ token })
    expect(revoke.status).toBe(200)

    const res = await listTools(token)
    expect(res.status).toBe(401)
    expect(res.headers['www-authenticate']).toContain('error="invalid_token"')
  })

  it('rejects malformed bearer tokens', async () => {
    const res = await listTools('not-a-jwt')
    expect(res.status).toBe(401)
    expect(res.headers['www-authenticate']).toContain('error="invalid_token"')
  })
})

describe('entry wiring', () => {
  it('mounts the oauth routers in index.ts behind OAUTH_ENABLED', () => {
    const src = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf-8')
    expect(src).toContain('app.use(wellKnownRouter)')
    expect(src).toContain('app.use(oauthRouter)')
  })
})

describe('feature flag', () => {
  it('does not register /mcp/oauth when OAUTH_ENABLED is off', async () => {
    vi.resetModules()
    process.env.OAUTH_ENABLED = 'false'
    try {
      const { default: freshRouter } = await import('../src/routes/mcp')
      const fresh = express()
      fresh.use(express.json())
      fresh.use('/mcp', freshRouter)
      const res = await request(fresh)
        .post('/mcp/oauth')
        .send({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
      expect(res.status).toBe(404)
    } finally {
      process.env.OAUTH_ENABLED = 'true'
      vi.resetModules()
    }
  })
})
