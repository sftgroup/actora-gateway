// ---------------------------------------------------------------------------
// Actora Gateway — G4 本域按次定价副本（迁移 113）
// ---------------------------------------------------------------------------
// `rm_agent_listing_prices` 是 G2 `agent_listings` 定价列的同库触发器副本
// （唯一写入口是源表上的 trg_agent_listing_prices_rm_sync）。G4 只读消费，
// **不回源** `agent_listings`：副本缺失 / 版本自洽不变式被破坏一律拒绝。
//
// 注意：本文件刻意不 import `services/per-call-price`（G2），否则 G4→G2 边
// 会以「校验函数」的形式继续存在；单价有效性在这里按 082 口径就地校验。
// ---------------------------------------------------------------------------

import { getPool } from '../lib/db'
import { log } from './chain-data-reader'

/** 单次按次价上限 10 万美元（与 082 口径一致，防手滑写成百万）。 */
const MAX_PER_CALL_USD_CENTS = 10_000_000

export type PerCallPriceRead =
  | { ok: true; cents: number; priceVersion: string }
  | { ok: false; reason: 'missing' | 'stale' | 'error' }

/**
 * 读副本里的按次美元价。
 * - 无行 / `pricing_type != 'per_call'` / `price_usd_cents` 非法 → missing
 * - `synced_at < source_updated_at` → stale（副本自洽不变式被破坏）
 * - 查询异常 → error（仅日志，不抛给上层）
 * 任何失败都不回源。
 */
export async function getPerCallPriceForPay(
  chain: string,
  agentId: number,
): Promise<PerCallPriceRead> {
  if (!Number.isInteger(agentId) || agentId === 0) {
    return { ok: false, reason: 'missing' }
  }
  const listingChain = agentId < 0 ? 'central' : chain

  try {
    const { rows } = await getPool().query(
      `SELECT price_usd_cents, pricing_type, price_version, source_updated_at, synced_at
         FROM rm_agent_listing_prices
        WHERE chain = $1 AND agent_id = $2
        LIMIT 1`,
      [listingChain, agentId],
    )
    const row = rows[0]
    if (!row) return { ok: false, reason: 'missing' }

    const priceVersion =
      row.price_version === null || row.price_version === undefined
        ? ''
        : String(row.price_version)
    const cents = Number(row.price_usd_cents)
    if (
      row.pricing_type !== 'per_call' ||
      !priceVersion ||
      !Number.isInteger(cents) ||
      cents <= 0 ||
      cents > MAX_PER_CALL_USD_CENTS
    ) {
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
      `getPerCallPriceForPay failed (chain=${listingChain} agentId=${agentId}): ${
        (err as Error).message
      }`,
    )
    return { ok: false, reason: 'error' }
  }
}
