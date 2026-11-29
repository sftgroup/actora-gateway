// ---------------------------------------------------------------------------
// Actora Gateway — Keel listing 增量对账
// ---------------------------------------------------------------------------
// 开发者撤回/改价都由我们主动 PATCH/DELETE，本地状态是权威的。但条目也可能在
// Keel 侧被运营删除或改状态（例如 `a22c9c58…` 因修库被删）。如果不做对账，
// 本地会一直显示「已就绪」，直到下次调价 PATCH 404 才自愈。
//
// Keel 提供 `GET /market/listings/mine?since=<ISO8601>`：返回该时间点后变更的
// 条目，并合并墓碑（`status='deleted'` + `deletedAt`）。本任务每小时拉一次增量：
//   · status !== 'approved' ⇒ 本地置 `x402_pay_to_verified=false`，x402 停用（409）
//   · 游标推进到本批最大的 updatedAt/deletedAt
//
// 只由 0 号实例执行（cluster ×2 会重复处理）。
// ---------------------------------------------------------------------------

import { config } from '../config'
import { getPool } from '../lib/db'
import { isPrimaryInstance } from '../lib/instance'
import { invalidateTenantX402Listing } from '../platform/services/tenant-store'
import { listMyListingsSince, type KeelListing } from './keel-listings'

const PAGE_SIZE = 200
const MAX_PAGES = 5
/** 首次运行（无游标行）时回看的窗口。 */
const DEFAULT_LOOKBACK_MS = 24 * 3600_000

let timer: ReturnType<typeof setInterval> | null = null

export interface ReconcileSummary {
  scanned: number
  invalidated: number
  cursor: string
}

async function readCursor(): Promise<string> {
  const { rows } = await getPool().query(
    `SELECT since FROM x402_listing_cursor WHERE id = TRUE`,
  )
  const since = rows[0]?.since
  if (since instanceof Date) return since.toISOString()
  if (typeof since === 'string') return new Date(since).toISOString()
  return new Date(Date.now() - DEFAULT_LOOKBACK_MS).toISOString()
}

async function saveCursor(since: string): Promise<void> {
  await getPool().query(
    `INSERT INTO x402_listing_cursor (id, since, updated_at)
     VALUES (TRUE, $1, NOW())
     ON CONFLICT (id) DO UPDATE SET since = EXCLUDED.since, updated_at = NOW()`,
    [since],
  )
}

/** 条目已不可用于结算 → 本地标记失效，`resolveKeelPayee` 会拒绝该 agent 的付费调用。 */
async function invalidateTenant(listing: KeelListing): Promise<number> {
  const changed = await invalidateTenantX402Listing(listing.id, listing.status)
  if (changed > 0) {
    console.warn(
      `[x402-listing] Keel 条目 ${listing.id} 状态变为 ${listing.status}，` +
        `该收款地址已停用 (payTo=${listing.payTo})`,
    )
  }
  return changed
}

/**
 * 拉取一次增量并对账。未配置 Keel key 或请求失败时返回 null（只记日志）。
 */
export async function runX402ListingReconcile(): Promise<ReconcileSummary | null> {
  if (!config.keelX402PaymentsKey) return null
  try {
    let since = await readCursor()
    let scanned = 0
    let invalidated = 0
    let maxCursor: string | null = null
    let offset = 0

    for (let page = 0; page < MAX_PAGES; page++) {
      const result = await listMyListingsSince(since, { limit: PAGE_SIZE, offset })
      scanned += result.listings.length
      for (const listing of result.listings) {
        if (listing.status !== 'approved') invalidated += await invalidateTenant(listing)
      }
      if (result.maxCursor && (!maxCursor || result.maxCursor > maxCursor)) {
        maxCursor = result.maxCursor
      }
      offset += result.listings.length
      if (result.listings.length < PAGE_SIZE || offset >= result.total) break
    }

    // 推进游标；无变更时保持不变，避免窗口漂移漏掉同毫秒并列条目。
    if (maxCursor && maxCursor > since) {
      await saveCursor(maxCursor)
      since = maxCursor
    }
    if (scanned > 0) {
      console.log(`[x402-listing] reconciled: scanned=${scanned} invalidated=${invalidated}`)
    }
    return { scanned, invalidated, cursor: since }
  } catch (err) {
    console.warn(`[x402-listing] 对账失败: ${(err as Error).message}`)
    return null
  }
}

export function startX402ListingReconcile(): ReturnType<typeof setInterval> | null {
  if (!config.keelX402PaymentsKey) {
    console.log('[x402-listing] disabled (KEEL_X402_PAYMENTS_KEY empty)')
    return null
  }
  if (!isPrimaryInstance()) {
    console.log('[x402-listing] skipped on this worker')
    return null
  }
  const interval = config.x402ListingReconcileIntervalMs
  if (!Number.isFinite(interval) || interval <= 0) {
    console.log('[x402-listing] disabled (X402_LISTING_RECONCILE_INTERVAL_MS <= 0)')
    return null
  }
  if (timer) return timer

  void runX402ListingReconcile()
  timer = setInterval(() => void runX402ListingReconcile(), interval)
  timer.unref?.()
  console.log(`[x402-listing] started (interval=${interval}ms)`)
  return timer
}

export function stopX402ListingReconcile(): void {
  if (timer) clearInterval(timer)
  timer = null
}
