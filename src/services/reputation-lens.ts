// ---------------------------------------------------------------------------
// Actora Gateway — 信誉透镜（reputation-lens/v1）
// ---------------------------------------------------------------------------
// 口径 A（2026-10-22 定案）：
//   可信 clients = {PaymentReputationOracle} ∪ {有结算记录的付款方}
//   O（客观） = min(1, weight / 1e18)
//              weight = PaymentReputationOracle.getPaymentReputation(agentId) 的
//              第一返回值（WAD 18 位定点；单位换算后 1 = 满分）。
//   S（主观） = mean(value_i / 10^valueDecimals_i) / 100
//              仅统计 revoked=FALSE 且 client ∈ 最新白名单快照的 feedback；
//              value 约定为 0–100 分，故再除以 100 归一至 0–1。
//   R（综合） = 0.7 × O + 0.3 × S（结果四舍五入到 6 位小数）
//
//   任一侧无数据：
//     · 仅一侧有 → R 取该侧值，confidence 按该侧样本量；
//     · 两侧都无 → R = null、confidence = 'none'（前端显示「暂无数据」，不显示 0 分）。
//
//   confidence：0 条 = none；1–4 = low；5–19 = medium；≥20 = high。
//   两侧都有数据时，用主观样本量分级（主观分是逐条 feedback 的样本；客观侧
//   样本量是结算笔数，仅在无主观样本时兜底）。
//
// ⚠️ gateway/scripts/recompute-reputation.mjs 必须与本文件公式逐字一致。
// ---------------------------------------------------------------------------

import { getPool } from '../lib/db'
import type { ChainKey } from './chain-config'
import { oracleAddressFor, readOracleReputation } from './reputation-chain'

export type ReputationConfidence = 'none' | 'low' | 'medium' | 'high'

export interface ReputationLens {
  chain: ChainKey
  agentId: number
  objective: { value: number | null; sampleCount: number; source: 'oracle' }
  subjective: { value: number | null; sampleCount: number }
  composite: number | null
  confidence: ReputationConfidence
  whitelistVersion: number | null
  oracleAvailable: boolean
  updatedAt: string
}

/** 逐条用户评价（canonical 索引库；0–100 分）。 */
export interface AgentReview {
  client: string
  index: number
  score: number
  tag1: string
  tag2: string
  isRevoked: boolean
  createdAt: string
}

const MAX_REVIEWS = 200

/** 样本量 → 置信度分级（0/1–4/5–19/≥20）。 */
export function confidenceFor(sampleCount: number): ReputationConfidence {
  if (sampleCount <= 0) return 'none'
  if (sampleCount < 5) return 'low'
  if (sampleCount < 20) return 'medium'
  return 'high'
}

function round6(n: number): number {
  return Math.round(n * 1e6) / 1e6
}

/** value / 10^decimals，按 0–100 分解释后再 /100 归一。 */
function normalizeScore(value: unknown, decimals: unknown): number {
  const d = Math.max(0, Math.min(18, Number(decimals) || 0))
  const raw = Number(value) / 10 ** d
  return raw / 100
}

function clamp01(n: number): number {
  if (!Number.isFinite(n)) return 0
  return Math.min(1, Math.max(0, n))
}

interface SnapshotRow {
  version: number
  clients: unknown
}

function parseClients(raw: unknown): string[] {
  let arr: unknown = raw
  if (typeof arr === 'string') {
    try { arr = JSON.parse(arr) } catch { arr = [] }
  }
  if (!Array.isArray(arr)) return []
  return arr.map((v) => String(v).toLowerCase()).filter(Boolean)
}

/** 读取该链最新白名单快照（没有则 clients 为空、version=null）。 */
async function loadWhitelist(chain: ChainKey): Promise<{ version: number | null; clients: string[] }> {
  const { rows } = await getPool().query(
    `SELECT version, clients FROM reputation_whitelist_snapshots
      WHERE chain = $1 ORDER BY version DESC LIMIT 1`,
    [chain],
  )
  if (rows.length === 0) return { version: null, clients: [] }
  const row = rows[0] as SnapshotRow
  return { version: Number(row.version), clients: parseClients(row.clients) }
}

/** 主观分：DB 内未撤销 + 白名单内 client 的算术平均。 */
async function loadSubjective(
  chain: ChainKey,
  agentId: number,
  whitelist: string[],
): Promise<{ value: number | null; sampleCount: number }> {
  if (whitelist.length === 0) return { value: null, sampleCount: 0 }

  const { rows } = await getPool().query(
    `SELECT client_address, value, value_decimals, revoked
       FROM reputation_feedback
      WHERE chain = $1 AND agent_id = $2 AND revoked = FALSE
        AND LOWER(client_address) = ANY($3::text[])`,
    [chain, agentId, whitelist],
  )

  // 双重过滤：DB 已按 revoked / 白名单过滤，这里再兜一层，避免 mock / 旧库口径漂移。
  const trusted = new Set(whitelist)
  const scored = (rows as { client_address: string; value: unknown; value_decimals: unknown; revoked?: boolean }[])
    .filter((r) => !r.revoked && trusted.has(String(r.client_address).toLowerCase()))
    .map((r) => normalizeScore(r.value, r.value_decimals))

  if (scored.length === 0) return { value: null, sampleCount: 0 }
  const mean = scored.reduce((a, b) => a + b, 0) / scored.length
  return { value: round6(clamp01(mean)), sampleCount: scored.length }
}

export async function buildReputationLens(chain: ChainKey, agentId: number): Promise<ReputationLens> {
  const whitelist = await loadWhitelist(chain)
  const subjective = await loadSubjective(chain, agentId, whitelist.clients)

  const oracleAddress = oracleAddressFor(chain)
  const oracleAvailable = Boolean(oracleAddress)

  let objective: ReputationLens['objective'] = { value: null, sampleCount: 0, source: 'oracle' }
  if (oracleAvailable) {
    const r = await readOracleReputation(chain, agentId)
    if (r && r.settledCount > 0n) {
      // WAD → 0–1（单位：1 = 满分；权重可累加，按口径截断到 1）。
      objective = {
        value: clamp01(Number(r.weight) / 1e18),
        sampleCount: Number(r.settledCount),
        source: 'oracle',
      }
    }
  }

  const hasObj = objective.value !== null
  const hasSub = subjective.value !== null

  let composite: number | null = null
  let confidence: ReputationConfidence = 'none'
  if (hasObj && hasSub) {
    composite = round6(0.7 * objective.value! + 0.3 * subjective.value!)
    confidence = confidenceFor(subjective.sampleCount)
  } else if (hasObj) {
    composite = round6(objective.value!)
    confidence = confidenceFor(objective.sampleCount)
  } else if (hasSub) {
    composite = round6(subjective.value!)
    confidence = confidenceFor(subjective.sampleCount)
  }

  return {
    chain,
    agentId,
    objective,
    subjective,
    composite,
    confidence,
    whitelistVersion: whitelist.version,
    oracleAvailable,
    updatedAt: new Date().toISOString(),
  }
}

/**
 * 逐条用户评价（canonical 事件索引库）。
 *
 * 只返回用户提交的 feedback：Oracle 的 `payment-settlement` 聚合镜像不计入 ——
 * 它是客观分（O）的来源，不是一条用户评价。
 * 已撤销的行保留（前端标注），不做静默丢弃。
 */
export async function loadAgentReviews(
  chain: ChainKey,
  agentId: number,
  limit = 50,
): Promise<AgentReview[]> {
  const capped = Math.min(Math.max(1, Math.trunc(limit) || 50), MAX_REVIEWS)
  const { rows } = await getPool().query(
    `SELECT client_address, feedback_index, value, value_decimals, tag1, tag2, revoked, created_at
       FROM reputation_feedback
      WHERE chain = $1 AND agent_id = $2
        AND tag1 NOT ILIKE '%payment-settlement%'
        AND tag2 NOT ILIKE '%payment-settlement%'
      ORDER BY created_at DESC, feedback_index DESC
      LIMIT $3`,
    [chain, agentId, capped],
  )

  return (rows as Array<{
    client_address: string
    feedback_index: string | number
    value: string | number
    value_decimals: number
    tag1: string | null
    tag2: string | null
    revoked: boolean
    created_at: Date | string | null
  }>).map((r) => ({
    client: String(r.client_address),
    index: Number(r.feedback_index),
    score: round6(normalizeScore(r.value, r.value_decimals) * 100),
    tag1: String(r.tag1 ?? ''),
    tag2: String(r.tag2 ?? ''),
    isRevoked: Boolean(r.revoked),
    createdAt: r.created_at instanceof Date ? r.created_at.toISOString() : String(r.created_at ?? ''),
  }))
}
