// ---------------------------------------------------------------------------
// Actora Gateway — payment settlements（Keel 支付契约 v1）
// ---------------------------------------------------------------------------
// `reference` 唯一标识一次业务写操作（<= 100 字符）；重复提交不重复入账，
// 返回首次结果。响应字段为契约 v1 稳定字段，**不含 txHash**（tx_hash 仅内部留存）。
// ---------------------------------------------------------------------------

import { getPool } from '../lib/db'
import { log } from './chain-data-reader'

export const SETTLEMENT_REFERENCE_MAX = 100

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
  return record
}

export async function getSettlement(reference: string): Promise<SettlementRecord | null> {
  const { rows } = await getPool().query(
    `SELECT reference, chain_id, chain, payer, amount_wei, asset, method, metadata, settled_at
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
  const { rows } = await getPool().query(
    `INSERT INTO payment_settlements
       (reference, chain_id, chain, payer, amount_wei, asset, method, metadata, tx_hash)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     ON CONFLICT (reference) DO NOTHING
     RETURNING reference, chain_id, chain, payer, amount_wei, asset, method, metadata, settled_at`,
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
    ]
  )
  if (rows.length) return { record: toRecord(rows[0] as SettlementRow), created: true }

  const existing = await getSettlement(reference)
  if (!existing) throw new SettlementError(409, `settlement "${reference}" could not be recorded`)
  log.info(`settlement duplicate ignored (reference=${reference})`)
  return { record: existing, created: false }
}
