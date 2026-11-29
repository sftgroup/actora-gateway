// ---------------------------------------------------------------------------
// Actora Gateway — 租户 x402 收款地址（Keel listing 绑定）
// ---------------------------------------------------------------------------
// 存储口径（tenants 表，迁移 097）：
//   x402_pay_to         开发者收款地址（EVM）
//   x402_pay_to_verified 是否完成钱包签名自证（免签名登记为 false，不影响收款）
//   x402_listing_id     Keel listing id
//   x402_listing_status missing | pending | approved | rejected
//   x402_service_name   提交 listing 时用的 service 名（默认平台全局值）
//
// gate 解析规则（2026-11-15 起）：
//   · 租户未配置         → x402 不可用（409 x402_payee_not_configured），
//     **不再回落到平台地址代收**；平台地址只属于平台自营 Agent 自己的配置。
//   · 已配置且 approved  → 用租户地址，资金直达开发者（collector=developer）
//   · 已配置但未 approved → 拒绝付费（409 x402_payee_not_ready），
//     避免把用户的钱打到未登记地址。
//   · 查询失败 / 地址非法 → 失败关闭（503 x402_payee_unavailable / 409），
//     绝不因为 DB 抖动或脏数据静默改走其它地址。
// ---------------------------------------------------------------------------

import { getPool } from '../lib/db'
import { isEvmAddress } from '../lib/address'
import {
  clearTenantX402Payee,
  saveTenantX402Payee,
  setTenantX402Listing,
} from '../platform/services/tenant-store'
import { log } from './chain-data-reader'
import { findMyListing, KeelListingError, updateListing } from './keel-listings'
import type { TenantPayeePort } from '../shared/contracts'

export interface TenantPayee {
  payTo: string | null
  verified: boolean
  listingId: string | null
  listingStatus: string | null
  serviceName: string | null
}

/** 一次付费调用实际使用的收款方。 */
export type KeelPayee =
  | { source: 'tenant'; payTo: string }
  | { source: 'not_configured' }
  | { source: 'not_ready'; payTo: string; status: string | null }
  | { source: 'unavailable' }

const EMPTY_PAYEE: TenantPayee = {
  payTo: null,
  verified: false,
  listingId: null,
  listingStatus: null,
  serviceName: null,
}

export async function getTenantPayee(tenantId: string): Promise<TenantPayee> {
  const { rows } = await getPool().query(
    `SELECT x402_pay_to, x402_pay_to_verified, x402_listing_id, x402_listing_status, x402_service_name
       FROM tenants WHERE id = $1`,
    [tenantId],
  )
  const row = rows[0] as
    | {
        x402_pay_to: string | null
        x402_pay_to_verified: boolean
        x402_listing_id: string | null
        x402_listing_status: string | null
        x402_service_name: string | null
      }
    | undefined
  if (!row) return { ...EMPTY_PAYEE }
  return {
    payTo: row.x402_pay_to,
    verified: Boolean(row.x402_pay_to_verified),
    listingId: row.x402_listing_id,
    listingStatus: row.x402_listing_status,
    serviceName: row.x402_service_name,
  }
}

/** 登记成功后落库（approved 即可收款；免签名登记 verified=false）。 */
export async function saveTenantPayee(
  tenantId: string,
  input: {
    payTo: string
    listingId: string
    listingStatus: string
    serviceName: string | null
    verified: boolean
  },
): Promise<void> {
  await saveTenantX402Payee(tenantId, input)
}

/** 撤回收款地址：该 agent 的 x402 随之停用（不回落到平台地址）。 */
export async function clearTenantPayee(tenantId: string): Promise<void> {
  await clearTenantX402Payee(tenantId)
}

/**
 * 解析一次调用应使用的收款方（agent owner → tenant）。
 * 未配置收款地址时返回 `not_configured`（gate 直接拒绝，不回落平台地址）；
 * 查询失败按失败关闭处理（`unavailable`）：绝不因 DB 抖动把钱打进其它地址。
 */
export async function resolveKeelPayee(agentId: number, chain: string): Promise<KeelPayee> {
  try {
    const { rows } = await getPool().query(
      `SELECT t.x402_pay_to, t.x402_pay_to_verified, t.x402_listing_status
         FROM agents a
         JOIN tenants t ON LOWER(t.wallet_address) = LOWER(a.owner) AND t.status = 'active'
        WHERE a.id = $1 AND LOWER(a.chain) = LOWER($2)
        LIMIT 1`,
      [agentId, chain],
    )
    const row = rows[0] as
      | { x402_pay_to: string | null; x402_pay_to_verified: boolean; x402_listing_status: string | null }
      | undefined
    const payTo = typeof row?.x402_pay_to === 'string' ? row.x402_pay_to.trim() : ''
    if (!payTo) return { source: 'not_configured' }
    if (!isEvmAddress(payTo)) {
      log.warn(`x402 payee: 租户收款地址非法，拒绝付费 (agent=${agentId}): ${payTo}`)
      return { source: 'not_ready', payTo, status: 'invalid' }
    }
    // 免签名登记时 verified=false，但只要 Keel listing approved 就能收款。
    if (row!.x402_listing_status === 'approved') {
      return { source: 'tenant', payTo: payTo.toLowerCase() }
    }
    return { source: 'not_ready', payTo: payTo.toLowerCase(), status: row!.x402_listing_status }
  } catch (err) {
    // 查询失败：失败关闭。继续用其它地址收款会收错钱。
    log.warn(`x402 payee: 解析失败，拒绝生成挑战 (agent=${agentId}): ${(err as Error).message}`)
    return { source: 'unavailable' }
  }
}

/**
 * Keel listing 的目录展示价：租户名下（Base）最低按次价，单位 USDC 最小单位（6 位）。
 * 没有定价 Agent 时返回 '0'（保持旧行为：只有地址所有权，不标价）。
 */
export async function getTenantListingAmountWei(tenantId: string): Promise<string> {
  const { rows } = await getPool().query(
    `SELECT min(l.price_usd_cents)::int AS cents
       FROM agent_listings l
       JOIN agents a ON a.chain = l.chain AND a.id = l.agent_id
       JOIN tenants t ON LOWER(t.wallet_address) = LOWER(a.owner)
      WHERE t.id = $1
        AND l.chain = 'base'
        AND l.price_usd_cents IS NOT NULL
        AND l.price_usd_cents > 0`,
    [tenantId],
  )
  const cents = Number(rows[0]?.cents ?? 0)
  if (!Number.isFinite(cents) || cents <= 0) return '0'
  // 美分 → USDC 6 位：1 美分 = 10000。
  return String(Math.round(cents) * 10_000)
}

/**
 * 把租户在 Keel 目录的展示价同步为当前最低按次价。
 *
 * `amount` 在 EIP-712 签名域内，已签名条目无法重复登记（409），因此调价只能
 * 走 PATCH。这里只处理已 approved 的租户；失败仅告警，不影响本地调价。
 */
export async function syncTenantListingAmount(ownerWallet: string): Promise<void> {
  try {
    const { rows } = await getPool().query(
      `SELECT id, x402_pay_to, x402_service_name, x402_listing_id, x402_listing_status
         FROM tenants
        WHERE LOWER(wallet_address) = LOWER($1) AND status = 'active'
        LIMIT 1`,
      [ownerWallet],
    )
    const tenant = rows[0] as
      | {
          id: string
          x402_pay_to: string | null
          x402_service_name: string | null
          x402_listing_id: string | null
          x402_listing_status: string | null
        }
      | undefined
    if (!tenant?.x402_listing_id || tenant.x402_listing_status !== 'approved') return

    const amount = await getTenantListingAmountWei(tenant.id)
    try {
      await updateListing(tenant.x402_listing_id, { amount })
    } catch (err) {
      // Keel 侧条目被删除/重建（如运营修库）→ 按 payTo+service 找回并回写本地 id。
      if (!(err instanceof KeelListingError) || err.status !== 404 || !tenant.x402_pay_to) throw err
      const found = await findMyListing(tenant.x402_pay_to, tenant.x402_service_name ?? undefined)
      if (!found) throw err
      await updateListing(found.id, { amount })
      await setTenantX402Listing(tenant.id, found.id, found.status)
    }
  } catch (err) {
    log.warn(`x402 listing: 目录价同步失败 (owner=${ownerWallet}): ${(err as Error).message}`)
  }
}

/** P3-2d：G2 → G4 端口薄绑定（直连 syncTenantListingAmount）。 */
export const tenantPayeePort: TenantPayeePort = { syncListingAmount: syncTenantListingAmount }
