// ---------------------------------------------------------------------------
// Actora Gateway — Agent Run 落表（迁移 096）
// ---------------------------------------------------------------------------
// 「一次对话调用 = 一条 run」。这里只做生命周期与用量元数据，不存消息正文。
//
//   startRun()  调用通过校验/判权后 INSERT status='running'，返回 runId
//   finishRun() 流结束（ok）或失败（error）时回填用量、延迟与错误
//   getRun()    按 runId 精确查询（归属校验在路由层做）
//   listRuns()  admin 调用流水分页查询（多条件过滤）
//
// 写入是「尽力而为」：任何 DB 异常只记 warn，绝不影响对话本身。
// ---------------------------------------------------------------------------

import { randomUUID } from 'crypto'
import { getPool } from '../lib/db'
import { log } from './chain-data-reader'

export type AgentRunStatus = 'running' | 'ok' | 'error'
export type AgentRunLlmSource = '' | 'platform' | 'byok'

export interface AgentRun {
  runId: string
  tenantId: string | null
  tenantAddress: string
  subject: string
  endUserId: string | null
  chain: string
  agentId: number | null
  status: AgentRunStatus
  llmSource: AgentRunLlmSource
  model: string | null
  promptTokens: number
  completionTokens: number
  totalTokens: number
  toolCalls: number
  latencyMs: number | null
  messageChars: number
  idempotencyKey: string
  error: string
  startedAt: string
  finishedAt: string | null
  meta: Record<string, unknown>
}

export interface StartRunInput {
  tenantId?: string | null
  tenantAddress?: string
  subject?: string
  endUserId?: string | null
  chain?: string
  agentId?: number | null
  idempotencyKey?: string
  messageChars?: number
  meta?: Record<string, unknown>
}

export interface FinishRunPatch {
  status: Exclude<AgentRunStatus, 'running'>
  llmSource?: AgentRunLlmSource
  model?: string | null
  promptTokens?: number
  completionTokens?: number
  totalTokens?: number
  toolCalls?: number
  latencyMs?: number | null
  error?: string
  meta?: Record<string, unknown>
}

export interface ListRunsFilter {
  tenantId?: string
  subject?: string
  chain?: string
  agentId?: number
  status?: AgentRunStatus
  /** started_at >= since */
  since?: Date
  /** started_at <= until */
  until?: Date
  limit?: number
  offset?: number
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const MAX_LIMIT = 200
const DEFAULT_LIMIT = 50

const RUN_COLUMNS = `run_id, tenant_id, tenant_address, subject, end_user_id, chain,
  agent_id, status, llm_source, model, prompt_tokens, completion_tokens, total_tokens,
  tool_calls, latency_ms, message_chars, idempotency_key, error, started_at, finished_at, meta`

function iso(value: unknown): string | null {
  if (!value) return null
  return value instanceof Date ? value.toISOString() : String(value)
}

function mapRun(row: Record<string, any>): AgentRun {
  return {
    runId: String(row.run_id),
    tenantId: row.tenant_id ?? null,
    tenantAddress: row.tenant_address ?? '',
    subject: row.subject ?? '',
    endUserId: row.end_user_id ?? null,
    chain: row.chain ?? '',
    agentId: row.agent_id === null || row.agent_id === undefined ? null : Number(row.agent_id),
    status: row.status as AgentRunStatus,
    llmSource: (row.llm_source ?? '') as AgentRunLlmSource,
    model: row.model ?? null,
    promptTokens: Number(row.prompt_tokens ?? 0),
    completionTokens: Number(row.completion_tokens ?? 0),
    totalTokens: Number(row.total_tokens ?? 0),
    toolCalls: Number(row.tool_calls ?? 0),
    latencyMs: row.latency_ms === null || row.latency_ms === undefined ? null : Number(row.latency_ms),
    messageChars: Number(row.message_chars ?? 0),
    idempotencyKey: row.idempotency_key ?? '',
    error: row.error ?? '',
    startedAt: iso(row.started_at) ?? new Date().toISOString(),
    finishedAt: iso(row.finished_at),
    meta: row.meta ?? {},
  }
}

/** 新建一条 running 记录；即便落库失败也返回 runId（调用方用它做日志关联）。 */
export async function startRun(input: StartRunInput): Promise<string> {
  const runId = randomUUID()
  try {
    await getPool().query(
      `INSERT INTO agent_runs
         (run_id, tenant_id, tenant_address, subject, end_user_id, chain, agent_id,
          status, message_chars, idempotency_key, meta)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'running', $8, $9, $10::jsonb)`,
      [
        runId,
        input.tenantId ?? null,
        (input.tenantAddress ?? '').toLowerCase(),
        (input.subject ?? '').toLowerCase(),
        input.endUserId ?? null,
        (input.chain ?? '').toLowerCase(),
        input.agentId ?? null,
        input.messageChars ?? 0,
        input.idempotencyKey ?? '',
        JSON.stringify(input.meta ?? {}),
      ],
    )
  } catch (err) {
    log.warn(`startRun failed (agent=${input.agentId ?? 'inline'} chain=${input.chain ?? '-'}): ${(err as Error).message}`)
  }
  return runId
}

/** 回填终态；失败只记 warn。 */
export async function finishRun(runId: string, patch: FinishRunPatch): Promise<void> {
  try {
    await getPool().query(
      `UPDATE agent_runs
          SET status = $2,
              llm_source = $3,
              model = $4,
              prompt_tokens = $5,
              completion_tokens = $6,
              total_tokens = $7,
              tool_calls = $8,
              latency_ms = $9,
              error = $10,
              meta = meta || $11::jsonb,
              finished_at = NOW()
        WHERE run_id = $1`,
      [
        runId,
        patch.status,
        patch.llmSource ?? '',
        patch.model ?? null,
        patch.promptTokens ?? 0,
        patch.completionTokens ?? 0,
        patch.totalTokens ?? 0,
        patch.toolCalls ?? 0,
        patch.latencyMs ?? null,
        patch.error ?? '',
        JSON.stringify(patch.meta ?? {}),
      ],
    )
  } catch (err) {
    log.warn(`finishRun failed (run=${runId}): ${(err as Error).message}`)
  }
}

export async function getRun(runId: string): Promise<AgentRun | null> {
  if (!UUID_RE.test(String(runId))) return null
  const { rows } = await getPool().query(
    `SELECT ${RUN_COLUMNS} FROM agent_runs WHERE run_id = $1 LIMIT 1`,
    [runId],
  )
  return rows[0] ? mapRun(rows[0]) : null
}

/**
 * admin 列表：所有过滤条件都是可选的（后台按需收窄），按开始时间倒序分页。
 * 用 COUNT(*) OVER() 一次查询拿到过滤后的总数，避免第二条 COUNT 语句。
 */
export async function listRuns(
  filter: ListRunsFilter = {},
): Promise<{ runs: AgentRun[]; total: number }> {
  const where: string[] = []
  const params: unknown[] = []
  const push = (expr: string, value: unknown) => {
    params.push(value)
    where.push(`${expr} $${params.length}`)
  }

  if (filter.tenantId) push('tenant_id =', filter.tenantId)
  if (filter.subject) push('LOWER(subject) =', filter.subject.toLowerCase())
  if (filter.chain) push('chain =', filter.chain.toLowerCase())
  if (filter.agentId !== undefined) push('agent_id =', filter.agentId)
  if (filter.status) push('status =', filter.status)
  if (filter.since) push('started_at >=', filter.since)
  if (filter.until) push('started_at <=', filter.until)

  const limit = Math.min(Math.max(Number(filter.limit) || DEFAULT_LIMIT, 1), MAX_LIMIT)
  const offset = Math.max(Number(filter.offset) || 0, 0)

  const sql = `SELECT ${RUN_COLUMNS}, COUNT(*) OVER() AS total
     FROM agent_runs
     ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
     ORDER BY started_at DESC
     LIMIT $${params.length + 1} OFFSET $${params.length + 2}`
  const { rows } = await getPool().query(sql, [...params, limit, offset])

  return {
    runs: rows.map(mapRun),
    total: rows[0] ? Number(rows[0].total ?? 0) : 0,
  }
}
