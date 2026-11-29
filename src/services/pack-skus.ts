// ---------------------------------------------------------------------------
// Actora Gateway — 额度包目录（P2）
// ---------------------------------------------------------------------------
// `pack_skus` 只读视图：价格 = 成本 × 3（2026-11-12 定价）。
// 读取结果进程内缓存 60s；管理端改价后调用 clearPackSkuCache()。
// ---------------------------------------------------------------------------

import { getPool } from '../lib/db'
import { log } from './chain-data-reader'

export type PackKind = 'tokens' | 'x402_settle'

export interface PackSku {
  sku: string
  kind: PackKind
  units: bigint
  priceUsdCents: number
  features: Record<string, unknown>
}

const PACK_KINDS: readonly PackKind[] = ['tokens', 'x402_settle']
const CACHE_TTL_MS = 60_000

let cache: { loadedAt: number; skus: PackSku[] } | null = null
let inflight: Promise<PackSku[]> | null = null

function parseRow(row: Record<string, unknown>): PackSku | null {
  const kind = String(row.kind)
  if (!PACK_KINDS.includes(kind as PackKind)) return null

  const priceUsdCents = Number(row.price_usd_cents)
  if (!Number.isInteger(priceUsdCents) || priceUsdCents <= 0) return null

  let units: bigint
  try {
    units = BigInt(String(row.units ?? '0'))
  } catch {
    return null
  }
  if (units <= 0n) return null

  const features =
    row.features && typeof row.features === 'object' && !Array.isArray(row.features)
      ? (row.features as Record<string, unknown>)
      : {}

  return {
    sku: String(row.sku),
    kind: kind as PackKind,
    units,
    priceUsdCents,
    features,
  }
}

async function loadAll(): Promise<PackSku[]> {
  if (cache && Date.now() - cache.loadedAt < CACHE_TTL_MS) return cache.skus
  if (inflight) return inflight

  inflight = (async () => {
    const { rows } = await getPool().query(
      `SELECT sku, kind, units::text AS units, price_usd_cents, features
         FROM pack_skus
        WHERE enabled = TRUE
        ORDER BY sort, sku`,
    )

    const skus: PackSku[] = []
    for (const row of rows as Record<string, unknown>[]) {
      const sku = parseRow(row)
      if (sku) {
        skus.push(sku)
      } else {
        log.warn(`pack_skus: skipped invalid row ${JSON.stringify(row)}`)
      }
    }

    cache = { loadedAt: Date.now(), skus }
    return skus
  })()

  try {
    return await inflight
  } finally {
    inflight = null
  }
}

/** 列出上架中的包；传 kind 时只返回该类。 */
export async function listPackSkus(kind?: PackKind): Promise<PackSku[]> {
  const skus = await loadAll()
  return kind ? skus.filter((sku) => sku.kind === kind) : skus
}

/** 按 SKU 读取；未上架 / 不存在返回 null。 */
export async function getPackSku(sku: string): Promise<PackSku | null> {
  const wanted = sku.trim()
  const skus = await loadAll()
  return skus.find((item) => item.sku === wanted) ?? null
}

/** 清空缓存；改价或上下架后调用。 */
export function clearPackSkuCache(): void {
  cache = null
  inflight = null
}
