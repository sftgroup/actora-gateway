// ---------------------------------------------------------------------------
// Actora Gateway — 一次性领取码（Stripe 支付 → MCP API Key）
// ---------------------------------------------------------------------------
// 无钱包调用者付款成功后，平台生成一次性领取码；用户在 /claim 页面用它
// 换取一把 API Key。明文 Key 只在领取时生成并返回一次，库里只存 hash。
// ---------------------------------------------------------------------------

import crypto from 'crypto'
import { getPool } from '../lib/db'
import { config } from '../config'
import { generateApiKey, hashApiKey } from '../middleware/auth'
import { log } from './chain-data-reader'
import type { ClaimCodesPort } from '../shared/contracts'

export type ClaimPurpose = 'tenant-plan' | 'agent-subscription' | 'pack'

const CLAIM_TTL_MS = 7 * 24 * 60 * 60 * 1000

export interface CreateClaimInput {
  tenantId: string
  email: string
  purpose: ClaimPurpose
  /** 平台 Stripe 的 Checkout Session id；发布者 BYO Stripe 时可省略。 */
  sessionId?: string | null
  agentId?: number | null
  chain?: string | null
}

function hashCode(code: string): string {
  return crypto.createHash('sha256').update(code).digest('hex')
}

/**
 * 生成领取码。同一 session 的重复 webhook 不会产生多个可用码。
 * @returns 明文 code 与领取页地址（发布者把该地址展示在支付成功页）。
 */
export async function createClaim(input: CreateClaimInput): Promise<{ code: string; claimUrl: string }> {
  const pool = getPool()

  if (input.sessionId) {
    const { rows } = await pool.query(
      `SELECT 1 FROM stripe_claim_codes
        WHERE session_id = $1 AND consumed_at IS NULL AND expires_at > NOW()
        LIMIT 1`,
      [input.sessionId]
    )
    if (rows.length > 0) {
      // 已发过码：不再返回明文（无法反推），调用方应引导用户使用原链接。
      return { code: '', claimUrl: `${config.oauthIssuer}/claim?session_id=${encodeURIComponent(input.sessionId)}` }
    }
  }

  const code = `claim_${crypto.randomBytes(24).toString('hex')}`
  await pool.query(
    `INSERT INTO stripe_claim_codes
       (code_hash, tenant_id, purpose, session_id, agent_id, chain, email, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, NOW() + ($8 * INTERVAL '1 millisecond'))`,
    [
      hashCode(code),
      input.tenantId,
      input.purpose,
      input.sessionId ?? null,
      input.agentId ?? null,
      input.chain ?? null,
      input.email,
      CLAIM_TTL_MS,
    ]
  )
  log.info(`claim code issued (tenant=${input.tenantId}, purpose=${input.purpose}, agent=${input.agentId ?? '-'})`)

  return {
    code,
    claimUrl: input.sessionId
      ? `${config.oauthIssuer}/claim?session_id=${encodeURIComponent(input.sessionId)}`
      : `${config.oauthIssuer}/claim?code=${code}`,
  }
}

export interface ConsumedClaim {
  tenantId: string
  address: string
  email: string
  purpose: ClaimPurpose
  agentId: number | null
  chain: string | null
  apiKey: string
}

async function consume(where: string, params: unknown[]): Promise<ConsumedClaim | null> {
  const pool = getPool()
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const { rows } = await client.query(
      `SELECT c.id, c.tenant_id, c.email, c.purpose, c.agent_id, c.chain, t.wallet_address
         FROM stripe_claim_codes c
         JOIN tenants t ON t.id = c.tenant_id
        WHERE ${where}
          AND c.consumed_at IS NULL
          AND c.expires_at > NOW()
        LIMIT 1
        FOR UPDATE OF c`,
      params
    )
    const row = rows[0]
    if (!row) {
      await client.query('ROLLBACK')
      return null
    }

    const apiKey = generateApiKey()
    await client.query(
      `INSERT INTO tenant_access_keys (tenant_id, label, key_hash)
       VALUES ($1, $2, $3)`,
      [row.tenant_id, `stripe:${row.purpose}`, hashApiKey(apiKey)]
    )
    await client.query(
      `UPDATE stripe_claim_codes SET consumed_at = NOW() WHERE id = $1`,
      [row.id]
    )
    await client.query('COMMIT')

    log.info(`claim consumed (tenant=${row.tenant_id}, purpose=${row.purpose})`)
    return {
      tenantId: row.tenant_id,
      address: row.wallet_address,
      email: row.email,
      purpose: row.purpose,
      agentId: row.agent_id == null ? null : Number(row.agent_id),
      chain: row.chain ?? null,
      apiKey,
    }
  } catch (err) {
    await client.query('ROLLBACK')
    throw err
  } finally {
    client.release()
  }
}

/** 平台 Stripe：用 Checkout Session id 领取（成功页 URL 自带）。 */
export function consumeClaimBySession(sessionId: string): Promise<ConsumedClaim | null> {
  return consume('c.session_id = $1', [sessionId])
}

/** 发布者 BYO Stripe：用一次性 code 领取。 */
export function consumeClaimByCode(code: string): Promise<ConsumedClaim | null> {
  return consume('c.code_hash = $1', [hashCode(code)])
}

// ── P3-3b 序1：端口实现对象（仅供组合根装配） ─────────────────────────────
// 入参按契约 CreateClaimLike（与 CreateClaimInput 结构等价），返回 { code, claimUrl }。
export const claimCodesPort: ClaimCodesPort = {
  createClaim: (input) => createClaim(input),
  consumeBySession: (sessionId) => consumeClaimBySession(sessionId),
  consumeByCode: (code) => consumeClaimByCode(code),
}
