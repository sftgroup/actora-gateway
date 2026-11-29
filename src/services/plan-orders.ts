// ---------------------------------------------------------------------------
// Actora Gateway — 平台套餐链上订单（P5）
// ---------------------------------------------------------------------------
// 买平台套餐（Pro / Enterprise）走「直转 + txHash 核销」：
//   创建订单 → 用户向平台 x402 收款地址转 USDC/USDT → 提交 txHash →
//   核销成功后把套餐写到租户（`applyPlanToTenant`，同步日配额 / RPM / 并发）。
//
// 订单状态机复用 `platform-orders.ts`（与买包一致）；本文件只负责
// 「套餐定价 / 资产角色 plan / 套餐绑定」。
// ---------------------------------------------------------------------------

import { getPool } from '../lib/db'
import { config } from '../config'
import type { SettlementChain } from '../lib/stablecoins'
import { applyPlanToTenantRecord } from '../platform/services/tenant-store'
import { isDepositAddressEnabled } from './deposit-addresses'
import {
  assignOrderDepositAddress,
  insertPlatformOrder,
  loadPlatformOrder,
  PlatformOrderError,
  resolvePlatformAsset,
  resolvePlatformPayee,
  settlePlatformOrder,
  type PlatformOrderRow,
} from './platform-orders'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export interface CreatePlanOrderParams {
  tenantId: string
  /** `plans.id`（UUID）。 */
  planId: string
  chain: SettlementChain
  /** 结算资产符号，缺省 USDC。 */
  symbol?: string
  /** 邮箱入口传 true：分配订单专属收款地址（需总开关 + 灰度链同时命中）。 */
  depositAddress?: boolean
}

export interface PlanOrder {
  intentId: string
  purpose: 'plan'
  planId: string
  planSlug: string
  priceUsdCents: number
  chain: SettlementChain
  asset: {
    symbol: string
    address: string
    decimals: number
    /** 应付金额（资产最小单位）。 */
    amount: string
  }
  payTo: string
  /** 邮箱订单专属收款地址；钱包订单不返回。与 `payTo` 同值。 */
  depositAddress?: string
  /** 扫链周期（秒），前端据此提示「约 N 秒自动到账」。 */
  scanIntervalSec?: number
  expiresAt: string
}

export interface PlanOrderView extends PlanOrder {
  status: 'created' | 'paid' | 'expired' | 'cancelled'
  paidTx: string | null
  paidAt: string | null
  createdAt: string
}

export interface ConfirmPlanOrderResult {
  intentId: string
  status: 'paid'
  planId: string
  planSlug: string
  tenantId: string
  payer: string
  paidTx: string
  paidAt: string
  /** false = 该订单此前已核销（重复提交 txHash）。 */
  newlyPaid: boolean
}

interface PlanPrice {
  id: string
  slug: string
  priceUsdCents: number
}

/** 读取在售套餐的美元价（美分）；不存在 / 停用 / 未定价返回 null。 */
async function resolvePlanPrice(planId: string): Promise<PlanPrice | null> {
  if (!UUID_RE.test(planId)) return null
  const { rows } = await getPool().query(
    `SELECT id, slug, price_monthly FROM plans WHERE id = $1 AND is_active = TRUE LIMIT 1`,
    [planId],
  )
  const row = rows[0]
  if (!row) return null
  const usd = Number(row.price_monthly)
  if (!Number.isFinite(usd) || usd <= 0) return null
  return { id: String(row.id), slug: String(row.slug), priceUsdCents: Math.ceil(usd * 100) }
}

function planIdOf(row: PlatformOrderRow): string {
  return String(row.metadata?.planId ?? '')
}

function toOrder(row: PlatformOrderRow): PlanOrder {
  return {
    intentId: row.intent_id,
    purpose: 'plan',
    planId: planIdOf(row),
    planSlug: String(row.metadata?.planSlug ?? ''),
    priceUsdCents: Number(row.metadata?.priceUsdCents ?? 0),
    chain: row.chain as SettlementChain,
    asset: {
      symbol: row.asset_symbol,
      address: String(row.metadata?.assetAddress ?? ''),
      decimals: row.asset_decimals,
      amount: row.expected_units,
    },
    payTo: String(row.payee ?? ''),
    expiresAt: row.expires_at ? row.expires_at.toISOString() : '',
  }
}

/**
 * 创建套餐订单。返回给前端的字段足以完成一笔精确金额的链上转账。
 */
export async function createPlanOrder(params: CreatePlanOrderParams): Promise<PlanOrder> {
  const { tenantId, planId, chain } = params
  const plan = await resolvePlanPrice(planId)
  if (!plan) {
    throw new PlatformOrderError(404, `plan ${planId} not found, inactive, or not priced in USD`)
  }

  const asset = await resolvePlatformAsset(chain, params.symbol, 'plan')
  const useDeposit = params.depositAddress === true && isDepositAddressEnabled(chain)
  // 建址前先落一个空收款方占位：邮箱订单不依赖平台共享地址，建址失败整单 503。
  const payTo = useDeposit ? '' : resolvePlatformPayee(chain)
  const metadata = {
    kind: 'plan',
    planId: plan.id,
    planSlug: plan.slug,
    priceUsdCents: plan.priceUsdCents,
    assetAddress: asset.address,
  }

  const created = await insertPlatformOrder({
    tenantId,
    purpose: 'plan',
    chain,
    asset,
    priceUsdCents: plan.priceUsdCents,
    payTo,
    metadata,
    ...(useDeposit ? { ttlSec: config.depositAddressTtlMinutes * 60 } : {}),
  })

  const depositAddress = useDeposit
    ? await assignOrderDepositAddress({
        intentId: created.intentId,
        tenantId,
        chain,
        symbol: asset.symbol,
      })
    : undefined

  return {
    intentId: created.intentId,
    purpose: 'plan',
    planId: plan.id,
    planSlug: plan.slug,
    priceUsdCents: plan.priceUsdCents,
    chain,
    asset: {
      symbol: asset.symbol,
      address: asset.address,
      decimals: asset.decimals,
      amount: created.expectedUnits.toString(),
    },
    payTo: depositAddress ?? payTo,
    ...(depositAddress
      ? { depositAddress, scanIntervalSec: Math.round(config.depositScanIntervalMs / 1000) }
      : {}),
    expiresAt: created.expiresAt.toISOString(),
  }
}

/** 读订单；传 tenantId 时限定租户，省略则按 intentId 直读（公开支付页）。 */
export async function getPlanOrder(intentId: string, tenantId?: string): Promise<PlanOrderView | null> {
  const row = await loadPlatformOrder(intentId, 'plan', tenantId)
  if (!row) return null
  return {
    ...toOrder(row),
    status: row.status as PlanOrderView['status'],
    paidTx: row.paid_tx,
    paidAt: row.paid_at ? row.paid_at.toISOString() : null,
    createdAt: row.created_at.toISOString(),
  }
}

/**
 * txHash 核销：校验链上转账 → CAS 状态 → 把套餐写到订单归属的租户。
 * 同一订单重复提交同一 txHash 幂等成功；换 txHash 或重复 tx 一律 409。
 */
export async function confirmPlanOrder(params: {
  intentId: string
  txHash: string
  chain?: SettlementChain
  /** 鉴权入口传租户 id；公开入口省略，按订单归属落账。 */
  tenantId?: string
}): Promise<ConfirmPlanOrderResult> {
  const settled = await settlePlatformOrder({
    intentId: params.intentId,
    purpose: 'plan',
    tenantId: params.tenantId,
    txHash: params.txHash,
    chain: params.chain,
    onPaid: async (client, order) => {
      const applied = await applyPlanToTenantRecord(order.tenant_id, planIdOf(order), {
        resetQuota: true,
        executor: client,
      })
      if (!applied) {
        throw new PlatformOrderError(409, 'plan not found or inactive; payment kept for manual review')
      }
    },
  })

  const { order } = settled
  return {
    intentId: order.intent_id,
    status: 'paid',
    planId: planIdOf(order),
    planSlug: String(order.metadata?.planSlug ?? ''),
    tenantId: order.tenant_id,
    payer: settled.payer,
    paidTx: settled.paidTx,
    paidAt: settled.paidAt,
    newlyPaid: settled.newlyPaid,
  }
}
