// ---------------------------------------------------------------------------
// Actora Gateway — A2A Worker LLM 助手
// ---------------------------------------------------------------------------

import { getPool } from '../../lib/db'
import { config } from '../../config'
import { decryptApiKey } from '../../lib/crypto'
import type { A2ATools } from './tools'

export interface LLMConfig {
  endpoint: string
  apiKey: string
  model: string
}

export async function resolveLLMConfig(pool: ReturnType<typeof getPool>, tenantId: string | null): Promise<LLMConfig | null> {
  if (tenantId) {
    const { rows } = await pool.query(
      `SELECT * FROM tenant_api_keys WHERE tenant_id = $1 AND is_active = true ORDER BY random() LIMIT 1`, [tenantId]
    )
    if (rows.length > 0) return { endpoint: rows[0].endpoint, apiKey: decryptApiKey(rows[0].api_key, config.masterEncryptionKey), model: rows[0].model || config.defaultModel }
  }
  const { rows: pks } = await pool.query(`SELECT * FROM platform_api_keys WHERE is_active = true ORDER BY random() LIMIT 1`)
  if (pks.length > 0) return { endpoint: pks[0].endpoint, apiKey: decryptApiKey(pks[0].api_key, config.masterEncryptionKey), model: pks[0].models?.[0] || config.defaultModel }
  return null
}

// ── LLM Call with Tools (ReAct) ──────────────────────────────────────────

export interface LLMToolCallResponse {
  choices: { message: { role: string; content: string | null; tool_calls?: { id: string; function: { name: string; arguments: string } }[] } }[]
  tokens: number
}

export async function callLLMWithTools(
  cfg: LLMConfig,
  messages: { role: string; content: string | null; tool_calls?: any[]; tool_call_id?: string }[],
  tools: A2ATools,
): Promise<LLMToolCallResponse> {
  const body: Record<string, unknown> = {
    model: cfg.model,
    messages,
    max_tokens: 2048,
    temperature: 0.3,
  }
  if (tools.length > 0) {
    body.tools = tools
    body.tool_choice = 'auto'
  }

  const res = await fetch(`${cfg.endpoint}/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${cfg.apiKey}` },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(120_000),
  })

  if (!res.ok) {
    const errText = await res.text().catch(() => 'unknown error')
    throw new Error(`LLM call failed (HTTP ${res.status}): ${errText.slice(0, 200)}`)
  }

  const data = await res.json()
  return {
    choices: data.choices || [],
    tokens: data.usage?.total_tokens || 0,
  }
}
