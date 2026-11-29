// ---------------------------------------------------------------------------
// Actora Gateway — G4 本域订阅计划美元价副本（迁移 112）
// ---------------------------------------------------------------------------
// `rm_plan_usd_prices` 是 G2 `plan_usd_prices` 的同库触发器副本（唯一写入口是
// 源表上的 trg_plan_usd_prices_rm_sync）。G4 只读消费，**不回源** `plan_usd_prices`：
// 副本缺失 / 版本自洽不变式被破坏一律拒绝，避免双轨读与脏价结算。
// ---------------------------------------------------------------------------

import { getPool } from '../lib/db'
import { log } from './chain-data-reader'

export type PlanPriceRead =
  | { ok: true; cents: number; priceVersion: string }
  | { ok: false; reason: 'missing' | 'stale' | 'error' }

/**
 * 读副本里的计划美元价。
 * - 无行 / price_version 为空 / cents 非正整数 → missing
 * - synced_at < source_updated_at → stale（副本自洽不变式被破坏）
 * - 查询异常 → error（仅日志，不抛给上层）
 * 任何失败都不回源。
 */
export async function getPlanPriceForPay(
  chain: string,
  agentId: number,
  planId: number,
): Promise<PlanPriceRead> {
  try {
    const { rows } = await getPool().query(
      `SELECT price_usd_cents, price_version, source_updated_at, synced_at
         FROM rm_plan_usd_prices
        WHERE chain = $1 AND agent_id = $2 AND plan_id = $3
        LIMIT 1`,
      [chain, agentId, planId],
    )
    const row = rows[0]
    if (!row) return { ok: false, reason: 'missing' }

    const priceVersion =
      row.price_version === null || row.price_version === undefined
        ? ''
        : String(row.price_version)
    const cents = Number(row.price_usd_cents)
    if (!priceVersion || !Number.isInteger(cents) || cents <= 0) {
      return { ok: false, reason: 'missing' }
    }

    const syncedAt = row.synced_at ? new Date(row.synced_at).getTime() : NaN
    const sourceUpdatedAt = row.source_updated_at
      ? new Date(row.source_updated_at).getTime()
      : NaN
    if (
      !Number.isFinite(syncedAt) ||
      !Number.isFinite(sourceUpdatedAt) ||
      syncedAt < sourceUpdatedAt
    ) {
      return { ok: false, reason: 'stale' }
    }

    return { ok: true, cents, priceVersion }
  } catch (err) {
    log.warn(
      `getPlanPriceForPay failed (chain=${chain} agentId=${agentId} planId=${planId}): ${
        (err as Error).message
      }`,
    )
    return { ok: false, reason: 'error' }
  }
}
