// ---------------------------------------------------------------------------
// Actora Gateway — Tenant BYOK Key Resolution
// ---------------------------------------------------------------------------
// Single source of truth for "given a tenant_api_keys.id, load + decrypt the
// tenant's own LLM credential". Previously copy-pasted in chat.ts /
// chat-tasks.ts / agent-runs.ts, each with slightly different guards — the
// chat.ts copy was the only one validating the UUID shape, so a malformed id
// sent to the other two hit Postgres and surfaced a "invalid input syntax for
// type uuid" as a 500 instead of the intended 400.
// ---------------------------------------------------------------------------

import { getPool } from '../lib/db'
import { decryptApiKey } from '../lib/crypto'
import { config } from '../config'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * UUID shape guard for `tenant_api_keys.id` (a uuid column). Non-UUID input
 * must be rejected before it reaches Postgres — see routes/tenant.ts and
 * routes/chat.ts for the original per-site copies this replaces.
 */
export function isUuid(value: unknown): boolean {
  return UUID_RE.test(String(value ?? '').trim())
}

export interface ResolvedTenantKey {
  id: string
  provider: string | null
  key: string
  endpoint: string
  model: string | null
}

/**
 * Load an active BYOK key owned by `tenantId`. Returns null — never throws —
 * when the tenant is unknown, the id is malformed, or the key is missing /
 * inactive; callers own the HTTP status (400 in the chat proxies, 404 in the
 * tenant console).
 */
export async function resolveTenantKey(
  tenantKeyId: unknown,
  tenantId: string | null | undefined,
): Promise<ResolvedTenantKey | null> {
  if (!tenantId || !isUuid(tenantKeyId)) return null
  const { rows } = await getPool().query(
    `SELECT * FROM tenant_api_keys WHERE id = $1 AND tenant_id = $2 AND is_active = true`,
    [String(tenantKeyId).trim(), tenantId],
  )
  if (rows.length === 0) return null
  const tk = rows[0]
  return {
    id: tk.id,
    provider: tk.provider ?? null,
    key: decryptApiKey(tk.api_key, config.masterEncryptionKey),
    endpoint: tk.endpoint,
    model: tk.model ?? null,
  }
}
