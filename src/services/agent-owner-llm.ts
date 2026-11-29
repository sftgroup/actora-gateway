// ---------------------------------------------------------------------------
// Actora Gateway — Agent owner's BYOK credential presence / resolution
// ---------------------------------------------------------------------------
// Guest (no access_token) calls run on the developer's own active default LLM
// credential. When the developer has not configured one, the agent may opt into
// the platform LLM fallback (P6, see services/agent-llm.ts): the platform key
// executes and tokens are billed to the owner tenant. Without that opt-in the
// call is rejected up-front (including the x402 path, so guests are never
// charged for a call that cannot run).
// ---------------------------------------------------------------------------

import { config } from '../config'
import { decryptApiKey } from '../lib/crypto'
import { getPool } from '../lib/db'
import type { AgentOwnerLlmPort } from '../shared/contracts'
import { log } from './chain-data-reader'

export interface OwnerLlmKey {
  apiKey: string
  endpoint: string
  model: string | null
}

interface OwnerKeyRow {
  api_key: string
  endpoint: string
  model: string | null
}

const OWNER_KEY_SQL = `SELECT k.api_key, k.endpoint, k.model
                           FROM agents a
                           JOIN tenants t ON LOWER(t.wallet_address) = LOWER(a.owner)
                           JOIN tenant_api_keys k ON k.tenant_id = t.id
                            AND k.is_active = true AND k.is_default = true
                          WHERE a.id = $1 AND a.chain = $2
                          LIMIT 1`

/**
 * Whether a wallet has an active default BYOK credential.
 * Guest calls only use the explicit default; other active keys are for the
 * developer's own sessions.
 */
export async function hasDefaultLlmKey(owner: string | null | undefined): Promise<boolean> {
  if (!owner) return false
  try {
    const { rows } = await getPool().query(
      `SELECT 1
         FROM tenants t
         JOIN tenant_api_keys k ON k.tenant_id = t.id
          AND k.is_active = true AND k.is_default = true
        WHERE LOWER(t.wallet_address) = LOWER($1)
        LIMIT 1`,
      [owner],
    )
    return rows.length > 0
  } catch (err) {
    log.warn(`hasDefaultLlmKey failed (owner=${owner}): ${(err as Error).message}`)
    return false
  }
}

/**
 * Load the agent owner's active default BYOK key.
 * Returns null when the agent/tenant/default key is missing or cannot be
 * decrypted — callers must treat null as "guest execution unavailable"
 * (fail-closed).
 */
export async function resolveAgentOwnerLlmKey(
  agentId: number,
  chain: string,
): Promise<OwnerLlmKey | null> {
  if (!Number.isInteger(agentId) || agentId === 0) return null
  const central = agentId < 0
  try {
    const { rows } = await getPool().query<OwnerKeyRow>(OWNER_KEY_SQL, [
      agentId,
      central ? 'central' : chain,
    ])
    const row = rows[0]
    if (!row) return null
    return {
      apiKey: decryptApiKey(row.api_key, config.masterEncryptionKey),
      endpoint: row.endpoint,
      model: row.model ?? null,
    }
  } catch (err) {
    log.warn(`resolveAgentOwnerLlmKey failed (agent=${agentId} chain=${chain}): ${(err as Error).message}`)
    return null
  }
}

// ── P3-3c C 段：端口实现对象（仅供组合根装配） ─────────────────────────────
// 只导出 hasDefaultLlmKey；resolveAgentOwnerLlmKey 不在契约内，保持文件内直引。
// 函数体与语义零改动：内部吞错返回 false（fail-closed）。
export const agentOwnerLlmPort: AgentOwnerLlmPort = { hasDefaultLlmKey }
