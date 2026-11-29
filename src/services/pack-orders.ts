// ---------------------------------------------------------------------------
// Actora Gateway — 额度包平台订单（P3）
// ---------------------------------------------------------------------------
// 买包走平台自营收款：用户按 SKU 下单 → 转账到平台的 x402 收款地址 →
// 提交 txHash 核销 → 写入 `tenant_credits`（结算次数 / token）。
//
// 订单状态机（创建 / 过期 / CAS / tx 校验 / 幂等）在 `platform-orders.ts`；
// 本文件只负责「SKU → 价格 / 资产角色 pack / 授予额度」这一层。
// ---------------------------------------------------------------------------

import type { SettlementChain } from '../lib/stablecoins'
import { config } from '../config'
import { getPackSku, type PackKind } from './pack-skus'
import { grantCreditsTx } from './tenant-credits'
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

export interface CreatePackOrderParams {
  tenantId: string
  sku: string
  chain: SettlementChain
  /** 结算资产符号，缺省 USDC。 */
  symbol?: string
  /** 邮箱入口传 true：分配订单专属收款地址（需总开关 + 灰度链同时命中）。 */
  depositAddress?: boolean
}

export interface PackOrder {
  intentId: string
  purpose: 'pack'
  sku: string
  kind: PackKind
  units: string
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

export interface PackOrderView extends PackOrder {
  status: 'created' | 'paid' | 'expired' | 'cancelled'
  paidTx: string | null
  paidAt: string | null
  createdAt: string
}

export interface ConfirmPackOrderResult {
  intentId: string
  status: 'paid'
  sku: string
  kind: PackKind
  units: string
  /** 订单归属租户（公开入口据此发领取码）。 */
  tenantId: string
  payer: string
  paidTx: string
  paidAt: string
  /** false = 该订单此前已核销（重复提交 txHash）。 */
  newlyPaid: boolean
}

function orderKind(row: PlatformOrderRow): PackKind {
  return row.metadata?.kind === 'tokens' ? 'tokens' : 'x402_settle'
}

/**
 * 创建买包订单。返回给前端的字段足以完成一笔精确金额的链上转账。
 */
export async function createPackOrder(params: CreatePackOrderParams): Promise<PackOrder> {
  const { tenantId, sku: skuId, chain } = params
  const sku = await getPackSku(skuId)
  if (!sku) throw new PlatformOrderError(404, `pack SKU ${skuId} not found or disabled`)

  const asset = await resolvePlatformAsset(chain, params.symbol, 'pack')
  const useDeposit = params.depositAddress === true && isDepositAddressEnabled(chain)
  // 建址前先落一个空收款方占位：邮箱订单不依赖平台共享地址，建址失败整单 503。
  const payTo = useDeposit ? '' : resolvePlatformPayee(chain)
  const metadata = {
    kind: sku.kind,
    units: sku.units.toString(),
    priceUsdCents: sku.priceUsdCents,
    assetAddress: asset.address,
  }

  const created = await insertPlatformOrder({
    tenantId,
    purpose: 'pack',
    chain,
    asset,
    priceUsdCents: sku.priceUsdCents,
    payTo,
    sku: sku.sku,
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
    purpose: 'pack',
    sku: sku.sku,
    kind: sku.kind,
    units: sku.units.toString(),
    priceUsdCents: sku.priceUsdCents,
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

/**
 * 读买包订单；传 tenantId 时限定租户，省略则按 intentId 直读（公开支付页）。
 */
export async function getPackOrder(intentId: string, tenantId?: string): Promise<PackOrderView | null> {
  const row = await loadPlatformOrder(intentId, 'pack', tenantId)
  if (!row) return null
  return {
    intentId: row.intent_id,
    purpose: 'pack',
    sku: String(row.sku ?? ''),
    kind: orderKind(row),
    units: String(row.metadata?.units ?? '0'),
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
    status: row.status as PackOrderView['status'],
    paidTx: row.paid_tx,
    paidAt: row.paid_at ? row.paid_at.toISOString() : null,
    createdAt: row.created_at.toISOString(),
  }
}

/**
 * txHash 核销：校验链上转账 → CAS 状态 → 授予额度。
 * 同一订单重复提交同一 txHash 幂等成功；换 txHash 或重复 tx 一律 409。
 */
export async function confirmPackOrder(params: {
  intentId: string
  txHash: string
  chain?: SettlementChain
  /** 鉴权入口传租户 id；公开入口省略，按订单归属落账。 */
  tenantId?: string
}): Promise<ConfirmPackOrderResult> {
  const settled = await settlePlatformOrder({
    intentId: params.intentId,
    purpose: 'pack',
    tenantId: params.tenantId,
    txHash: params.txHash,
    chain: params.chain,
    onPaid: async (client, order) => {
      await grantCreditsTx(client, {
        tenantId: order.tenant_id,
        kind: orderKind(order),
        units: Number(String(order.metadata?.units ?? '0')),
        source: 'pack',
        intentId: order.intent_id,
      })
    },
  })

  const { order } = settled
  return {
    intentId: order.intent_id,
    status: 'paid',
    sku: String(order.sku ?? ''),
    kind: orderKind(order),
    units: String(order.metadata?.units ?? '0'),
    tenantId: order.tenant_id,
    payer: settled.payer,
    paidTx: settled.paidTx,
    paidAt: settled.paidAt,
    newlyPaid: settled.newlyPaid,
  }
}
