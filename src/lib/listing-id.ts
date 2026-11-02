// ---------------------------------------------------------------------------
// Actora Gateway — 上架 ID 解析（链上市场 + 中心化）
// ---------------------------------------------------------------------------
// 上架 / 定价 / 发布者收款回调共用：链上 ID 是 canonical tokenId（正整数），
// 中心化 ID 是 `agents` 负号全局序列。抽到 lib 是为了避免路由之间互相 import。
// ---------------------------------------------------------------------------

export type ListingChain = 'bsc' | 'ethereum' | 'base' | 'central'

export const LISTING_CHAINS: readonly ListingChain[] = ['bsc', 'ethereum', 'base', 'central']
export const CHAIN_LABEL = 'bsc / ethereum / base / central'

export function parseListingChain(value: unknown): ListingChain | null {
  const raw = String(value ?? '').trim().toLowerCase()
  return (LISTING_CHAINS as readonly string[]).includes(raw) ? (raw as ListingChain) : null
}

export function parseListingAgentId(chain: ListingChain, value: unknown): number | null {
  if (chain !== 'central') {
    const raw = typeof value === 'number' ? String(value) : String(value ?? '').trim()
    if (!/^\d+$/.test(raw)) return null
    const id = Number(raw)
    if (!Number.isSafeInteger(id) || id <= 0 || id > 2_147_483_647) return null
    return id
  }
  const raw = String(value ?? '').trim()
  if (!/^-\d+$/.test(raw)) return null
  const id = Number(raw)
  if (!Number.isSafeInteger(id) || id >= 0 || id < -2_147_483_648) return null
  return id
}
