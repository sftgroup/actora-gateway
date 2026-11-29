// ---------------------------------------------------------------------------
// Actora Gateway — Agent LLM 解析（BYOK → 平台 LLM 兜底，P6）
// ---------------------------------------------------------------------------
// 解析顺序：
//   1. 开发者默认 BYOK（tenant_api_keys.is_active && is_default）
//   2. 无 BYOK 且 agents.use_platform_llm = true → 平台 LLM（由 conversation
//      service 使用自身平台 Key 执行，token 计入 Agent 所有者租户）
//   3. 否则无可用凭证 → none（调用方返回 developer_llm_key_required）
//
// 平台模式的额度闸门与 Agent 日上限由本文件提供，调用方必须在收费 / 执行前
// 调用；计量在任务结束后由调用方通过 billPlatformTokens + recordUsage 完成。
// ---------------------------------------------------------------------------

import { config } from '../config'
import { decryptApiKey } from '../lib/crypto'
import { getPool } from '../lib/db'
import { log } from './chain-data-reader'
import type { OwnerLlmKey } from './agent-owner-llm'

export interface PlatformLlmContext {
  ownerTenantId: string
  ownerWallet: string
  model: string | null
  dailyLimit: number
}

export type AgentLlmResolution =
  | { mode: 'byok'; key: OwnerLlmKey }
  | ({ mode: 'platform' } & PlatformLlmContext)
  | { mode: 'none'; reason: 'no_tenant' | 'no_key' }

interface AgentLlmRow {
  tenant_id: string
  wallet_address: string
  api_key: string | null
  endpoint: string | null
  key_model: string | null
  use_platform_llm: boolean
  platform_llm_model: string | null
  platform_llm_daily_limit: number
}

const AGENT_LLM_SQL = `SELECT t.id AS tenant_id,
                              t.wallet_address,
                              k.api_key,
                              k.endpoint,
                              k.model AS key_model,
                              a.use_platform_llm,
                              a.platform_llm_model,
                              a.platform_llm_daily_limit
                         FROM agents a
                         JOIN tenants t ON LOWER(t.wallet_address) = LOWER(a.owner)
                    LEFT JOIN tenant_api_keys k ON k.tenant_id = t.id
                          AND k.is_active = true AND k.is_default = true
                        WHERE a.id = $1 AND a.chain = $2
                        LIMIT 1`

/** 解析一次调用可用的 LLM 凭证（开发者默认 BYOK 优先，其次平台兜底）。 */
export async function resolveAgentLlm(
  agentId: number,
  chain: string,
): Promise<AgentLlmResolution> {
  if (!Number.isInteger(agentId) || agentId === 0) return { mode: 'none', reason: 'no_tenant' }
  const central = agentId < 0
  try {
    const { rows } = await getPool().query<AgentLlmRow>(AGENT_LLM_SQL, [
      agentId,
      central ? 'central' : chain,
    ])
    const row = rows[0]
    if (!row) return { mode: 'none', reason: 'no_tenant' }

    if (row.api_key) {
      try {
        return {
          mode: 'byok',
          key: {
            apiKey: decryptApiKey(row.api_key, config.masterEncryptionKey),
            endpoint: row.endpoint ?? '',
            model: row.key_model ?? null,
          },
        }
      } catch (err) {
        log.warn(
          `agent llm: 默认 BYOK 解密失败，尝试平台兜底 (agent=${agentId}): ${(err as Error).message}`,
        )
      }
    }

    if (row.use_platform_llm) {
      const limit = Number(row.platform_llm_daily_limit)
      return {
        mode: 'platform',
        ownerTenantId: row.tenant_id,
        ownerWallet: row.wallet_address,
        model: row.platform_llm_model?.trim() || null,
        // 0 = 不设日上限（PUT /platform-llm 与前端文案同口径）；只有非数值才回落 500
        dailyLimit: Number.isFinite(limit) && limit >= 0 ? limit : 500,
      }
    }

    return { mode: 'none', reason: 'no_key' }
  } catch (err) {
    log.warn(`resolveAgentLlm failed (agent=${agentId} chain=${chain}): ${(err as Error).message}`)
    return { mode: 'none', reason: 'no_tenant' }
  }
}

/**
 * Agent 级平台 LLM 日上限（UTC 自然日，按 usage_logs.key_source='platform_agent' 计）。
 * limit <= 0 表示不设上限。超限返回 {used, limit}，否则 null。
 */
export async function checkAgentPlatformDailyCap(
  agentId: number,
  limit: number,
): Promise<{ used: number; limit: number } | null> {
  if (!Number.isFinite(limit) || limit <= 0) return null
  try {
    const { rows } = await getPool().query(
      `SELECT count(*)::int AS used
         FROM usage_logs
        WHERE key_source = 'platform_agent'
          AND agent_id = $1
          AND created_at >= date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'`,
      [agentId],
    )
    const used = Number(rows[0]?.used ?? 0)
    return used >= limit ? { used, limit } : null
  } catch (err) {
    // 查询失败时放行：额度闸门在平台配额处仍有兜底，不因计数故障整站 503。
    log.warn(`checkAgentPlatformDailyCap failed (agent=${agentId}): ${(err as Error).message}`)
    return null
  }
}
