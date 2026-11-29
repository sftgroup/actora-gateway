// ---------------------------------------------------------------------------
// Actora Gateway — 声誉三态（迁移 066）
// ---------------------------------------------------------------------------
// 三态描述「我们掌握了多少可信观测」，不是好坏：
//   unobserved：0 条观测 → 前端显示「暂无数据」，**不显示 0 分**；
//   limited   ：有观测但样本量不足 → 分数仅供参考；
//   verified  ：样本量达标 → 分数可对外背书。
//
// 观测 = 回执（065）+ Oracle 结算笔数（046 镜像）+ 未撤销评价（046）。
// 判定规则只在本文件实现一次；`agent_reputation_buckets` 只存刷新后的结果，
// 读路径（市场列表 / 详情）只做一次索引查询，不在请求里做聚合。
// ---------------------------------------------------------------------------

import { getPool } from '../lib/db'
import { isPrimaryInstance } from '../lib/instance'
import { log } from './chain-data-reader'
import type { AgentReputationPort } from '../shared/contracts'

/** 达到该观测数才算 verified。 */
export const VERIFIED_MIN_OBSERVATIONS = 20

const REFRESH_INTERVAL_MS = 5 * 60_000

export type ReputationState = 'verified' | 'limited' | 'unobserved'

export interface ReputationCounts {
  receiptCount: number
  okCount: number
  errorCount: number
  settlementCount: number
  feedbackCount: number
}

export interface AgentReputation extends ReputationCounts {
  chain: string
  agentId: number
  state: ReputationState
  observationCount: number
  /** 回执成功率（0–1）；无回执时为 null（不是 0）。 */
  successRate: number | null
  avgLatencyMs: number | null
  lastActivityAt: string | null
  computedAt: string | null
}

/** 三态判定：只按样本量，不按成功率高低下结论。 */
export function classifyReputation(counts: ReputationCounts): ReputationState {
  const observations = counts.receiptCount + counts.settlementCount + counts.feedbackCount
  if (observations <= 0) return 'unobserved'
  return observations >= VERIFIED_MIN_OBSERVATIONS ? 'verified' : 'limited'
}

export function observationCountOf(counts: ReputationCounts): number {
  return counts.receiptCount + counts.settlementCount + counts.feedbackCount
}

export function successRateOf(counts: ReputationCounts): number | null {
  if (counts.receiptCount <= 0) return null
  return Math.round((counts.okCount / counts.receiptCount) * 1e4) / 1e4
}

function unobserved(chain: string, agentId: number): AgentReputation {
  return {
    chain,
    agentId,
    state: 'unobserved',
    observationCount: 0,
    receiptCount: 0,
    okCount: 0,
    errorCount: 0,
    settlementCount: 0,
    feedbackCount: 0,
    successRate: null,
    avgLatencyMs: null,
    lastActivityAt: null,
    computedAt: null,
  }
}

const COLUMNS = `chain, agent_id, state, observation_count, receipt_count, ok_count,
  error_count, settlement_count, feedback_count, success_rate, avg_latency_ms,
  last_activity_at, computed_at`

function mapReputation(row: Record<string, any>): AgentReputation {
  return {
    chain: row.chain,
    agentId: Number(row.agent_id),
    state: row.state as ReputationState,
    observationCount: Number(row.observation_count ?? 0),
    receiptCount: Number(row.receipt_count ?? 0),
    okCount: Number(row.ok_count ?? 0),
    errorCount: Number(row.error_count ?? 0),
    settlementCount: Number(row.settlement_count ?? 0),
    feedbackCount: Number(row.feedback_count ?? 0),
    successRate: row.success_rate === null || row.success_rate === undefined ? null : Number(row.success_rate),
    avgLatencyMs: row.avg_latency_ms === null || row.avg_latency_ms === undefined ? null : Number(row.avg_latency_ms),
    lastActivityAt: row.last_activity_at ?? null,
    computedAt: row.computed_at ?? null,
  }
}

/** 单个 agent 的三态；无行时返回 unobserved（不返回 null）。 */
export async function getAgentReputation(chain: string, agentId: number): Promise<AgentReputation> {
  try {
    const { rows } = await getPool().query(
      `SELECT ${COLUMNS} FROM agent_reputation_buckets WHERE chain = $1 AND agent_id = $2 LIMIT 1`,
      [chain, agentId],
    )
    return rows[0] ? mapReputation(rows[0]) : unobserved(chain, agentId)
  } catch (err) {
    log.warn(`getAgentReputation failed (agent=${agentId} chain=${chain}): ${(err as Error).message}`)
    return unobserved(chain, agentId)
  }
}

/**
 * 批量读取（市场列表用）：一次索引查询，缺失条目按 unobserved 补齐。
 * 键为 `${chain}:${agentId}`，调用方据此把 reputation 挂到各自的行上。
 */
export async function listAgentReputations(
  items: Array<{ chain: string; agentId: number }>,
): Promise<Map<string, AgentReputation>> {
  const out = new Map<string, AgentReputation>()
  for (const item of items) {
    out.set(`${item.chain}:${item.agentId}`, unobserved(item.chain, item.agentId))
  }
  if (items.length === 0) return out
  try {
    const { rows } = await getPool().query(
      `SELECT ${COLUMNS} FROM agent_reputation_buckets
        WHERE (chain, agent_id) IN (SELECT * FROM UNNEST($1::text[], $2::int[]))`,
      [items.map((i) => i.chain), items.map((i) => i.agentId)],
    )
    for (const row of rows) {
      const rep = mapReputation(row)
      out.set(`${rep.chain}:${rep.agentId}`, rep)
    }
  } catch (err) {
    log.warn(`listAgentReputations failed: ${(err as Error).message}`)
  }
  return out
}

/** 聚合三种观测来源（一轮扫描，按 (chain, agent_id) 对齐）。 */
const AGGREGATE_SQL = `
  WITH keys AS (
    SELECT chain, agent_id FROM receipts
    UNION
    SELECT chain, agent_id FROM reputation_feedback WHERE revoked = FALSE
    UNION
    SELECT chain, agent_id FROM reputation_mirrors WHERE settled_count > 0
  ),
  r AS (
    SELECT chain, agent_id,
           COUNT(*)::int AS receipt_count,
           COUNT(*) FILTER (WHERE status = 'ok')::int AS ok_count,
           COUNT(*) FILTER (WHERE status = 'error')::int AS error_count,
           AVG(latency_ms)::int AS avg_latency_ms,
           MAX(issued_at) AS last_at
      FROM receipts
     GROUP BY chain, agent_id
  ),
  f AS (
    SELECT chain, agent_id, COUNT(*)::int AS feedback_count, MAX(created_at) AS last_at
      FROM reputation_feedback
     WHERE revoked = FALSE
     GROUP BY chain, agent_id
  ),
  m AS (
    SELECT chain, agent_id, settled_count::int AS settlement_count, mirrored_at AS last_at
      FROM reputation_mirrors
     WHERE settled_count > 0
  )
  SELECT k.chain, k.agent_id,
         COALESCE(r.receipt_count, 0) AS receipt_count,
         COALESCE(r.ok_count, 0) AS ok_count,
         COALESCE(r.error_count, 0) AS error_count,
         COALESCE(m.settlement_count, 0) AS settlement_count,
         COALESCE(f.feedback_count, 0) AS feedback_count,
         r.avg_latency_ms,
         GREATEST(r.last_at, f.last_at, m.last_at) AS last_activity_at
    FROM keys k
    LEFT JOIN r ON r.chain = k.chain AND r.agent_id = k.agent_id
    LEFT JOIN f ON f.chain = k.chain AND f.agent_id = k.agent_id
    LEFT JOIN m ON m.chain = k.chain AND m.agent_id = k.agent_id
`

export interface RefreshResult {
  total: number
  verified: number
  limited: number
}

/**
 * 全量重算三态（幂等）。由守护进程每 5 分钟跑一次；
 * 也可手动调用（运维脚本 / 回执补录后）。
 */
export async function refreshReputationBuckets(): Promise<RefreshResult> {
  const pool = getPool()
  const { rows } = await pool.query(AGGREGATE_SQL)

  const chains: string[] = []
  const agentIds: number[] = []
  const states: string[] = []
  const observations: number[] = []
  const receiptCounts: number[] = []
  const okCounts: number[] = []
  const errorCounts: number[] = []
  const settlementCounts: number[] = []
  const feedbackCounts: number[] = []
  const successRates: (number | null)[] = []
  const latencies: (number | null)[] = []
  const lastActivities: (string | null)[] = []

  for (const row of rows as Array<Record<string, any>>) {
    const counts: ReputationCounts = {
      receiptCount: Number(row.receipt_count ?? 0),
      okCount: Number(row.ok_count ?? 0),
      errorCount: Number(row.error_count ?? 0),
      settlementCount: Number(row.settlement_count ?? 0),
      feedbackCount: Number(row.feedback_count ?? 0),
    }
    const state = classifyReputation(counts)
    const lastActivity = row.last_activity_at
    chains.push(String(row.chain))
    agentIds.push(Number(row.agent_id))
    states.push(state)
    observations.push(observationCountOf(counts))
    receiptCounts.push(counts.receiptCount)
    okCounts.push(counts.okCount)
    errorCounts.push(counts.errorCount)
    settlementCounts.push(counts.settlementCount)
    feedbackCounts.push(counts.feedbackCount)
    successRates.push(successRateOf(counts))
    latencies.push(row.avg_latency_ms === null || row.avg_latency_ms === undefined ? null : Number(row.avg_latency_ms))
    lastActivities.push(
      lastActivity instanceof Date ? lastActivity.toISOString() : (lastActivity ?? null),
    )
  }

  if (chains.length === 0) return { total: 0, verified: 0, limited: 0 }

  await pool.query(
    `INSERT INTO agent_reputation_buckets
       (chain, agent_id, state, observation_count, receipt_count, ok_count, error_count,
        settlement_count, feedback_count, success_rate, avg_latency_ms, last_activity_at, computed_at)
     SELECT * FROM UNNEST(
       $1::text[], $2::int[], $3::text[], $4::int[], $5::int[], $6::int[], $7::int[],
       $8::int[], $9::int[], $10::numeric[], $11::int[], $12::timestamptz[]
     ) AS t(chain, agent_id, state, observation_count, receipt_count, ok_count, error_count,
            settlement_count, feedback_count, success_rate, avg_latency_ms, last_activity_at),
       NOW()
     ON CONFLICT (chain, agent_id) DO UPDATE
       SET state = EXCLUDED.state,
           observation_count = EXCLUDED.observation_count,
           receipt_count = EXCLUDED.receipt_count,
           ok_count = EXCLUDED.ok_count,
           error_count = EXCLUDED.error_count,
           settlement_count = EXCLUDED.settlement_count,
           feedback_count = EXCLUDED.feedback_count,
           success_rate = EXCLUDED.success_rate,
           avg_latency_ms = EXCLUDED.avg_latency_ms,
           last_activity_at = EXCLUDED.last_activity_at,
           computed_at = NOW()`,
    [
      chains, agentIds, states, observations, receiptCounts, okCounts, errorCounts,
      settlementCounts, feedbackCounts, successRates, latencies, lastActivities,
    ],
  )

  const verified = states.filter((s) => s === 'verified').length
  return { total: chains.length, verified, limited: states.length - verified }
}

let refreshTimer: NodeJS.Timeout | null = null

export function startReputationBucketRefresher(): void {
  if (refreshTimer) return
  if (!isPrimaryInstance()) return
  refreshTimer = setInterval(() => {
    refreshReputationBuckets().catch((err) =>
      log.warn(`reputation bucket refresh failed: ${(err as Error).message}`),
    )
  }, REFRESH_INTERVAL_MS)
  refreshTimer.unref?.()
}

export function stopReputationBucketRefresher(): void {
  if (refreshTimer) clearInterval(refreshTimer)
  refreshTimer = null
}

// ── P3-3a A 段：端口实现对象（仅供组合根装配） ─────────────────────────────
// listAgentReputations 的 Map 键 `${chain}:${agentId}` 原样透传，不改格式。
export const agentReputationPort: AgentReputationPort = {
  getAgentReputation,
  listAgentReputations,
}
