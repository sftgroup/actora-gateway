// ---------------------------------------------------------------------------
// Actora Gateway — 结算资产注册表（P0）
// ---------------------------------------------------------------------------
// 单一事实源：chain × symbol → 地址 / 精度 / 可用角色 / 单笔最小额（迁移 100）。
//   · per_call_402：x402 exact（仅 Base USDC；Solana 不在本表）
//   · direct      ：直转 + txHash 核销（订阅、按次 txHash 轨）
//   · plan        ：平台套餐链上付款
//   · pack        ：结算次数包 / token 包付款
// 读取结果进程内缓存 60s；写入侧（管理端）变更后调用 clearSettlementAssetCache()。
// ---------------------------------------------------------------------------

import { getPool } from '../lib/db'
import { isSettlementChain, type SettlementChain } from '../lib/stablecoins'
import { log } from './chain-data-reader'

export type SettlementAssetRole = 'per_call_402' | 'direct' | 'plan' | 'pack'

export interface SettlementAsset {
  chain: SettlementChain
  /** 大写符号，如 USDC / USDT / NATIVE */
  symbol: string
  /** 小写地址；原生币为全零地址 */
  address: string
  decimals: number
  /** 单笔最小额（最小单位），用于防粉尘 */
  minUnits: bigint
  roles: SettlementAssetRole[]
}

const ASSET_ROLES: readonly SettlementAssetRole[] = ['per_call_402', 'direct', 'plan', 'pack']
const CACHE_TTL_MS = 60_000

let cache: { loadedAt: number; assets: SettlementAsset[] } | null = null
let inflight: Promise<SettlementAsset[]> | null = null

function parseRow(row: Record<string, unknown>): SettlementAsset | null {
  const chain = String(row.chain)
  if (!isSettlementChain(chain)) return null

  const decimals = Number(row.decimals)
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 36) return null

  const rawRoles = Array.isArray(row.roles) ? row.roles : []
  const roles = rawRoles.filter(
    (role): role is SettlementAssetRole =>
      typeof role === 'string' && ASSET_ROLES.includes(role as SettlementAssetRole),
  )
  if (roles.length === 0) return null

  let minUnits: bigint
  try {
    minUnits = BigInt(String(row.min_units ?? '0'))
  } catch {
    return null
  }

  return {
    chain,
    symbol: String(row.symbol).toUpperCase(),
    address: String(row.address).toLowerCase(),
    decimals,
    minUnits,
    roles,
  }
}

async function loadAll(): Promise<SettlementAsset[]> {
  if (cache && Date.now() - cache.loadedAt < CACHE_TTL_MS) return cache.assets
  if (inflight) return inflight

  inflight = (async () => {
    const { rows } = await getPool().query(
      `SELECT chain, symbol, address, decimals, min_units::text AS min_units, roles
         FROM settlement_assets
        WHERE enabled = TRUE
        ORDER BY chain, symbol`,
    )

    const assets: SettlementAsset[] = []
    for (const row of rows as Record<string, unknown>[]) {
      const asset = parseRow(row)
      if (asset) {
        assets.push(asset)
      } else {
        log.warn(`settlement_assets: skipped invalid row ${JSON.stringify(row)}`)
      }
    }

    cache = { loadedAt: Date.now(), assets }
    return assets
  })()

  try {
    return await inflight
  } finally {
    inflight = null
  }
}

/** 列出某链可用资产；传 role 时只返回具备该角色的资产。 */
export async function listSettlementAssets(
  chain: SettlementChain,
  role?: SettlementAssetRole,
): Promise<SettlementAsset[]> {
  const assets = await loadAll()
  return assets.filter((asset) => asset.chain === chain && (!role || asset.roles.includes(role)))
}

/** 按符号读取资产；符号大小写不敏感。未注册 / 已禁用返回 null。 */
export async function getSettlementAsset(
  chain: SettlementChain,
  symbol: string,
): Promise<SettlementAsset | null> {
  const wanted = symbol.trim().toUpperCase()
  const assets = await loadAll()
  return assets.find((asset) => asset.chain === chain && asset.symbol === wanted) ?? null
}

/** 清空缓存；资产表变更后调用（下一次读取会重新查库）。 */
export function clearSettlementAssetCache(): void {
  cache = null
  inflight = null
}
