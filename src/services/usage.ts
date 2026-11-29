// ---------------------------------------------------------------------------
// Actora Gateway — Usage Logging Service
// ---------------------------------------------------------------------------
// Single source of truth for usage_logs inserts. Previously the same
// fire-and-forget INSERT was copy-pasted in chat.ts / chat-tasks.ts /
// agent-runs.ts / internal-task-billing.ts. Usage logging is non-critical and
// must never block callers (always fire-and-forget).
//
// usage_logs 是 G3 独占表，只追加不更新（docs/ownership.md）。HTTP 入口
// /internal/v1/usage/record 复用本文件的 insertUsageLog，并把它放进
// services/internal-idempotency 的事务里，保证「重复上报不重复计数」。
// ---------------------------------------------------------------------------

import { getPool } from '../lib/db'
import type { UsageRecordPort } from '../shared/contracts'
import type { SqlClient } from './internal-idempotency'

export interface RecordUsageParams {
  tenantId: string
  keySource: string
  model?: string
  tokensPrompt?: number
  tokensCompletion?: number
  tokensTotal?: number
  toolCalls?: number
  agentId?: string | number | null
  platformKeyId?: string | null
  tenantKeyId?: string | null
  /**
   * 调用方事件 id（可选）：U3 适配层用它作为 Idempotency-Key，便于同一事件
   * 因重试/重放重复上报时去重。不写入 usage_logs。
   */
  idempotencyKey?: string
}

const INSERT_USAGE_SQL = `INSERT INTO usage_logs (tenant_id, key_source, platform_key_id, tenant_key_id, provider, model, tokens_prompt, tokens_completion, tokens_total, tool_calls, agent_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`

function usageValues(p: RecordUsageParams): unknown[] {
  return [
    p.tenantId,
    p.keySource,
    p.platformKeyId ?? null,
    p.tenantKeyId ?? null,
    p.keySource === 'platform' || p.keySource === 'platform_agent' ? 'openai' : 'unknown',
    p.model ?? 'unknown',
    p.tokensPrompt ?? 0,
    p.tokensCompletion ?? 0,
    p.tokensTotal ?? 0,
    p.toolCalls ?? 0,
    p.agentId ?? null,
  ]
}

/**
 * 在给定事务句柄上追加一条 usage_logs 事件（只追加）。
 * 供幂等端点在同一事务内调用；失败会向上抛出，由事务回滚。
 */
export async function insertUsageLog(
  client: SqlClient,
  p: RecordUsageParams,
): Promise<void> {
  await client.query(INSERT_USAGE_SQL, usageValues(p))
}

/**
 * Fire-and-forget usage_logs insert. Never throws: failures are swallowed so
 * metering never blocks an (already-ended) SSE response.
 */
export function recordUsage(p: RecordUsageParams): void {
  getPool()
    .query(INSERT_USAGE_SQL, usageValues(p))
    .catch(() => { /* usage logging is non-critical */ })
}

// ── P3-3c C 段：端口实现对象（仅供组合根装配） ─────────────────────────────
// 函数体与语义零改动：recordUsage 仍为 fire-and-forget，失败静默。
export const usagePort: UsageRecordPort = { recordUsage }
