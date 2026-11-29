// ---------------------------------------------------------------------------
// Actora Gateway — payment settlements（Keel 支付契约 v1）
// ---------------------------------------------------------------------------
// `reference` 唯一标识一次业务写操作（<= 100 字符）；重复提交不重复入账，
// 返回首次结果。响应字段为契约 v1 稳定字段，**不含 txHash**（tx_hash 仅内部留存）。
// ---------------------------------------------------------------------------

import { getPool } from '../lib/db'
import { log } from './chain-data-reader'
import type { PaymentSettlementsPort } from '../shared/contracts'

export const SETTLEMENT_REFERENCE_MAX = 100
export const JOB_ID_MAX = 64

export interface SettlementRecord {
  reference: string
  chainId: number
  chain: string
  payer: string
  amountWei: string
  asset: string
  method?: string
  metadata?: Record<string, unknown>
  settledAt: string
  /** 归属的 job（跨 milestone 聚合键）；无 job 的普通支付为空。 */
  jobId?: string
  /** job 内的 milestone 序号；有 jobId 时缺省为 0。 */
  milestoneId?: number
}

export interface SettlementInput {
  reference: string
  chainId: number
  chain: string
  payer: string
  amountWei: string
  asset: string
  method?: string
  metadata?: Record<string, unknown>
  /** 内部留存，仅用于链上交叉核验；不进入 API 响应。 */
  txHash?: string
  /** 归属的 job；也可通过 metadata.jobId 传入。 */
  jobId?: string
  /** job 内的 milestone 序号；也可通过 metadata.milestoneId 传入。 */
  milestoneId?: number
}

export class SettlementError extends Error {
  constructor(public readonly status: number, message: string) {
    super(message)
    this.name = 'SettlementError'
  }
}

export function normalizeReference(input: unknown): string {
  const reference = String(input ?? '').trim()
  if (!reference) throw new SettlementError(400, 'reference is required')
  if (reference.length > SETTLEMENT_REFERENCE_MAX) {
    throw new SettlementError(400, `reference must be at most ${SETTLEMENT_REFERENCE_MAX} characters`)
  }
  return reference
}

/** jobId 为空时返回 null；超长直接拒绝，避免污染聚合键。 */
export function normalizeJobId(input: unknown): string | null {
  if (input === undefined || input === null) return null
  const jobId = String(input).trim()
  if (!jobId) return null
  if (jobId.length > JOB_ID_MAX) {
    throw new SettlementError(400, `jobId must be at most ${JOB_ID_MAX} characters`)
  }
  return jobId
}

/** milestoneId 为空时返回 null；非法值直接拒绝。 */
export function normalizeMilestoneId(input: unknown): number | null {
  if (input === undefined || input === null || input === '') return null
  const milestoneId = Number(input)
  if (!Number.isInteger(milestoneId) || milestoneId < 0) {
    throw new SettlementError(400, 'milestoneId must be a non-negative integer')
  }
  return milestoneId
}

/**
 * 解析 job 归属：
 *   * jobId 存在、milestoneId 缺省 → milestoneId = 0（单阶段 job 的隐式 milestone）；
 *   * 没有 jobId 时忽略 milestoneId，保持历史普通支付行为不变。
 */
function resolveJobRef(input: SettlementInput): { jobId: string | null; milestoneId: number | null } {
  const metadata = input.metadata ?? {}
  const jobId = normalizeJobId(input.jobId ?? metadata.jobId)
  if (!jobId) return { jobId: null, milestoneId: null }
  const milestoneId = normalizeMilestoneId(input.milestoneId ?? metadata.milestoneId)
  return { jobId, milestoneId: milestoneId ?? 0 }
}

interface SettlementRow {
  reference: string
  chain_id: number
  chain: string
  payer: string
  amount_wei: string
  asset: string
  method: string | null
  metadata: Record<string, unknown> | null
  settled_at: Date | string
  job_id: string | null
  milestone_id: number | null
}

function toRecord(row: SettlementRow): SettlementRecord {
  const settledAt = row.settled_at instanceof Date ? row.settled_at.toISOString() : String(row.settled_at)
  const record: SettlementRecord = {
    reference: row.reference,
    chainId: Number(row.chain_id),
    chain: row.chain,
    payer: row.payer,
    amountWei: String(row.amount_wei),
    asset: row.asset,
    settledAt,
  }
  if (row.method) record.method = row.method
  if (row.metadata) record.metadata = row.metadata
  if (row.job_id) record.jobId = row.job_id
  if (row.milestone_id !== null && row.milestone_id !== undefined) {
    record.milestoneId = Number(row.milestone_id)
  }
  return record
}

export async function getSettlement(reference: string): Promise<SettlementRecord | null> {
  const { rows } = await getPool().query(
    `SELECT reference, chain_id, chain, payer, amount_wei, asset, method, metadata,
            settled_at, job_id, milestone_id
       FROM payment_settlements WHERE reference = $1`,
    [reference]
  )
  return rows.length ? toRecord(rows[0] as SettlementRow) : null
}

/**
 * 幂等写入：`reference` 已存在时不覆盖，返回首次结果（`created=false`）。
 * 并发下由主键 + `ON CONFLICT DO NOTHING` 保证只有一次写入生效。
 */
export async function recordSettlement(
  input: SettlementInput
): Promise<{ record: SettlementRecord; created: boolean }> {
  const reference = normalizeReference(input.reference)
  const { jobId, milestoneId } = resolveJobRef(input)
  const { rows } = await getPool().query(
    `INSERT INTO payment_settlements
       (reference, chain_id, chain, payer, amount_wei, asset, method, metadata, tx_hash,
        job_id, milestone_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
     ON CONFLICT (reference) DO NOTHING
     RETURNING reference, chain_id, chain, payer, amount_wei, asset, method, metadata,
               settled_at, job_id, milestone_id`,
    [
      reference,
      input.chainId,
      input.chain,
      input.payer.toLowerCase(),
      String(input.amountWei),
      input.asset.toLowerCase(),
      input.method ?? null,
      input.metadata ? JSON.stringify(input.metadata) : null,
      input.txHash ? input.txHash.toLowerCase() : null,
      jobId,
      milestoneId,
    ]
  )
  if (rows.length) return { record: toRecord(rows[0] as SettlementRow), created: true }

  const existing = await getSettlement(reference)
  if (!existing) throw new SettlementError(409, `settlement "${reference}" could not be recorded`)
  log.info(`settlement duplicate ignored (reference=${reference})`)
  return { record: existing, created: false }
}

/** P3-3b 序2：G5 → G4 端口薄绑定（SettlementRecord 与 SettlementLike 逐字段同构，直连）。 */
export const paymentSettlementsPort: PaymentSettlementsPort = { getSettlement }
