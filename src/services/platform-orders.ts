// ---------------------------------------------------------------------------
// Actora Gateway — 平台订单公共内核（P5）
// ---------------------------------------------------------------------------
// 平台自营收款的两类订单共用同一套状态机：
//   · purpose='pack'：买额度包（结算次数 / token）
//   · purpose='plan'：买平台套餐
//
// 共同点：创建订单 → 用户向平台 x402 收款地址直转稳定币 → 提交 txHash 核销 →
// 在事务里 CAS（created → paid）并执行各自的授予动作（onPaid）。
//
//   · 收款方：`x402CollectorFor(chain).payTo`，不新增 treasury 配置；
//   · 资产：`settlement_assets` 中 roles 含对应角色的稳定币（USDC/USDT）；
//   · 金额：美元价按资产精度折算（多付不拦，少付拒绝）；
//   · 幂等：`payment_intents.paid_tx` 唯一 + 状态 CAS。
// ---------------------------------------------------------------------------

import { randomUUID } from 'node:crypto'
import { getPool } from '../lib/db'
import { isEvmAddress } from '../lib/address'
import type { SettlementChain } from '../lib/stablecoins'
import { x402CollectorFor, type ChainKey } from './chain-config'
import {
  getSettlementAsset,
  type SettlementAsset,
  type SettlementAssetRole,
} from './settlement-assets'
import { usdCentsToTokenUnits } from '../platform/lib/money'
import { readErc20PaymentTo } from './x402-direct'
import { ensureDepositAddress } from './deposit-addresses'
import type { CreditExecutor } from './tenant-credits'
import { log } from './chain-data-reader'
import { sendAlert } from './alert-channel'
import { tenantAlertsPort } from '../shared/contracts'

/** 业务校验 / 状态码错误：路由层按 status 直接返回。 */
export class PlatformOrderError extends Error {
  constructor(public status: number, message: string) {
    super(message)
    this.name = 'PlatformOrderError'
  }
}

/** 订单有效期：60 分钟（订单专属收款地址有效 1 小时；超时后不再自动授予，需重新下单）。 */
export const ORDER_TTL_SEC = 60 * 60

export type PlatformOrderPurpose = 'pack' | 'plan'
export type PlatformOrderStatus = 'created' | 'paid' | 'expired' | 'cancelled'

export interface PlatformOrderRow {
  intent_id: string
  tenant_id: string
  sku: string | null
  chain: string
  asset_symbol: string
  asset_decimals: number
  expected_units: string
  amount_wei: string | null
  payee: string | null
  status: string
  paid_tx: string | null
  paid_at: Date | null
  granted_at: Date | null
  expires_at: Date | null
  created_at: Date
  metadata: Record<string, unknown> | null
}

export const ORDER_COLUMNS = `intent_id, tenant_id::text, sku, chain, asset_symbol, asset_decimals,
  expected_units::text, amount_wei, payee, status, paid_tx, paid_at, granted_at, expires_at, created_at, metadata`

/** 读该链可用的结算资产；未注册 / 不具备所需角色 / 非 ERC-20 → 409。 */
export async function resolvePlatformAsset(
  chain: SettlementChain,
  symbol: string | undefined,
  role: SettlementAssetRole,
): Promise<SettlementAsset> {
  const wanted = symbol ?? 'USDC'
  const asset = await getSettlementAsset(chain, wanted)
  if (!asset || !asset.roles.includes(role)) {
    throw new PlatformOrderError(409, `asset ${wanted} is not available for ${role} payments on ${chain}`)
  }
  if (!asset.address || /^0x0{40}$/.test(asset.address)) {
    throw new PlatformOrderError(409, `asset ${asset.symbol} on ${chain} is not an ERC-20 token`)
  }
  return asset
}

/** 平台收款地址；该链未配置 → 409（与 x402 报价同口径）。 */
export function resolvePlatformPayee(chain: SettlementChain): string {
  const collector = x402CollectorFor(chain as ChainKey)
  if (!collector || !isEvmAddress(collector.payTo)) {
    throw new PlatformOrderError(409, `payments on ${chain} are not configured (X402_${chain.toUpperCase()}_PAY_TO)`)
  }
  return collector.payTo.toLowerCase()
}

export interface CreatePlatformOrderRowParams {
  tenantId: string
  purpose: PlatformOrderPurpose
  chain: SettlementChain
  asset: SettlementAsset
  priceUsdCents: number
  payTo: string
  /** 买包时写 SKU；买套餐留空。 */
  sku?: string | null
  metadata: Record<string, unknown>
  /** 覆盖订单有效期（秒）；邮箱订单用 `DEPOSIT_ADDRESS_TTL_MINUTES`。 */
  ttlSec?: number
}

export interface CreatedPlatformOrderRow {
  intentId: string
  expectedUnits: bigint
  expiresAt: Date
}

/** 写入 `payment_intents`；返回前端完成精确转账所需的最小信息。 */
export async function insertPlatformOrder(
  params: CreatePlatformOrderRowParams,
): Promise<CreatedPlatformOrderRow> {
  const { tenantId, purpose, chain, asset, priceUsdCents, payTo, sku = null, metadata } = params
  const expectedUnits = usdCentsToTokenUnits(priceUsdCents, asset.decimals)
  const intentId = `${purpose}-${randomUUID()}`
  const ttlSec = params.ttlSec && params.ttlSec > 0 ? params.ttlSec : ORDER_TTL_SEC
  const expiresAt = new Date(Date.now() + ttlSec * 1000)

  await getPool().query(
    // amount_wei 在 021 里是 TEXT，expected_units 是 NUMERIC：同一占位符被两类列
    // 引用会让 Postgres 报 42P08（inconsistent types deduced），必须各传一次。
    `INSERT INTO payment_intents
       (intent_id, method, subscriber, asset, amount_wei, currency, chain, status, metadata, payee,
        tenant_id, purpose, sku, asset_symbol, asset_decimals, expected_units, expires_at)
     VALUES ($1, 'chain', NULL, $2, $3, 'USD', $4, 'created', $5::jsonb, $6,
             $7, $8, $9, $10, $11, $12, $13)`,
    [
      intentId,
      asset.address,
      expectedUnits.toString(),
      chain,
      JSON.stringify(metadata),
      payTo,
      tenantId,
      purpose,
      sku,
      asset.symbol,
      asset.decimals,
      expectedUnits.toString(),
      expiresAt,
    ],
  )

  return { intentId, expectedUnits, expiresAt }
}

/** 把订单收款方改为订单专属地址（扫链与手动核销都以 `payee` 为准）。 */
export async function setPlatformOrderPayee(intentId: string, payee: string): Promise<void> {
  await getPool().query(
    `UPDATE payment_intents
        SET payee = $2, updated_at = NOW()
      WHERE intent_id = $1 AND status = 'created'`,
    [intentId, payee.toLowerCase()],
  )
}

/**
 * 邮箱入口下单后分配订单专属收款地址：建址成功再把 `payee` 改写为该地址。
 * 建址失败抛 `DepositAddressError`（503），订单保持 `created` 但地址仍为占位值，
 * 前端不会拿到错误地址，重试会新起订单。
 */
export async function assignOrderDepositAddress(params: {
  intentId: string
  tenantId: string
  chain: SettlementChain
  symbol: string
}): Promise<string> {
  const assigned = await ensureDepositAddress(params)
  await setPlatformOrderPayee(params.intentId, assigned.address)
  return assigned.address
}

/** 读订单；传 tenantId 时限定租户（鉴权入口），省略则按 intentId 直读。 */
export async function loadPlatformOrder(
  intentId: string,
  purpose: PlatformOrderPurpose,
  tenantId?: string,
): Promise<PlatformOrderRow | null> {
  const { rows } = tenantId
    ? await getPool().query(
        `SELECT ${ORDER_COLUMNS}
           FROM payment_intents
          WHERE intent_id = $1 AND purpose = $2 AND tenant_id = $3
          LIMIT 1`,
        [intentId, purpose, tenantId],
      )
    : await getPool().query(
        `SELECT ${ORDER_COLUMNS}
           FROM payment_intents
          WHERE intent_id = $1 AND purpose = $2
          LIMIT 1`,
        [intentId, purpose],
      )
  return (rows[0] as PlatformOrderRow | undefined) ?? null
}

/** 读订单归属租户；公开 GET 轮询在已核销时据此补发领取链接。 */
export async function getOrderTenantId(
  intentId: string,
  purpose: PlatformOrderPurpose,
): Promise<string | null> {
  const { rows } = await getPool().query(
    `SELECT tenant_id::text AS tenant_id
       FROM payment_intents
      WHERE intent_id = $1 AND purpose = $2
      LIMIT 1`,
    [intentId, purpose],
  )
  return (rows[0]?.tenant_id as string | undefined) ?? null
}

export interface PlatformOrderView {
  intentId: string
  purpose: PlatformOrderPurpose
  status: PlatformOrderStatus
  chain: SettlementChain
  asset: { symbol: string; address: string; decimals: number; amount: string }
  payTo: string
  expiresAt: string
  createdAt: string
  paidTx: string | null
  paidAt: string | null
  metadata: Record<string, unknown>
}

export function toPlatformOrderView(row: PlatformOrderRow): PlatformOrderView {
  return {
    intentId: row.intent_id,
    purpose: row.metadata?.kind === 'plan' ? 'plan' : 'pack',
    status: row.status as PlatformOrderStatus,
    chain: row.chain as SettlementChain,
    asset: {
      symbol: row.asset_symbol,
      address: String(row.metadata?.assetAddress ?? ''),
      decimals: row.asset_decimals,
      amount: row.expected_units,
    },
    payTo: String(row.payee ?? ''),
    expiresAt: row.expires_at ? row.expires_at.toISOString() : '',
    createdAt: row.created_at.toISOString(),
    paidTx: row.paid_tx,
    paidAt: row.paid_at ? row.paid_at.toISOString() : null,
    metadata: row.metadata ?? {},
  }
}

/** 鉴权入口的通用订单查询（purpose 由 metadata.kind 或前缀判定）。 */
export async function getPlatformOrderView(
  intentId: string,
  tenantId: string,
): Promise<PlatformOrderView | null> {
  const purpose: PlatformOrderPurpose = intentId.startsWith('plan-') ? 'plan' : 'pack'
  const row = await loadPlatformOrder(intentId, purpose, tenantId)
  return row ? toPlatformOrderView(row) : null
}

export interface SettlePlatformOrderResult {
  order: PlatformOrderRow
  payer: string
  paidTx: string
  paidAt: string
  newlyPaid: boolean
}

/**
 * txHash 核销：校验链上转账 → CAS 状态 → 执行授予动作（onPaid）。
 * 同一订单重复提交同一 txHash 幂等成功；换 txHash 或重复 tx 一律 409。
 */
export async function settlePlatformOrder(params: {
  intentId: string
  purpose: PlatformOrderPurpose
  /** 鉴权入口传租户 id；公开入口（套餐订单）省略，按订单归属落账。 */
  tenantId?: string
  txHash: string
  chain?: SettlementChain
  onPaid: (client: CreditExecutor, order: PlatformOrderRow) => Promise<void>
}): Promise<SettlePlatformOrderResult> {
  const { intentId, purpose, tenantId, onPaid } = params
  const txHash = params.txHash.trim().toLowerCase()
  if (!/^0x[0-9a-f]{64}$/.test(txHash)) {
    throw new PlatformOrderError(400, 'txHash must be a 0x-prefixed 32-byte hash')
  }

  const order = await loadPlatformOrder(intentId, purpose, tenantId)
  if (!order) throw new PlatformOrderError(404, `${purpose} order ${intentId} not found`)

  const paidAtIso = order.paid_at ? order.paid_at.toISOString() : new Date().toISOString()

  if (order.status === 'paid') {
    if (order.paid_tx && order.paid_tx.toLowerCase() === txHash) {
      return { order, payer: '', paidTx: order.paid_tx, paidAt: paidAtIso, newlyPaid: false }
    }
    throw new PlatformOrderError(409, `${purpose} order is already settled by another transaction`)
  }
  if (order.status !== 'created') {
    throw new PlatformOrderError(409, `${purpose} order is ${order.status}`)
  }
  if (order.expires_at && order.expires_at.getTime() <= Date.now()) {
    await getPool().query(
      `UPDATE payment_intents SET status = 'expired', updated_at = NOW()
        WHERE intent_id = $1 AND status = 'created'`,
      [intentId],
    )
    throw new PlatformOrderError(409, `${purpose} order has expired; please create a new one`)
  }
  if (params.chain && params.chain !== order.chain) {
    throw new PlatformOrderError(400, `tx chain does not match order chain (${order.chain})`)
  }
  if (!order.payee) {
    throw new PlatformOrderError(409, `${purpose} order has no payee`)
  }

  const expectedUnits = BigInt(order.expected_units)
  const paid = await readErc20PaymentTo(
    txHash,
    order.chain as ChainKey,
    String(order.metadata?.assetAddress ?? ''),
    order.payee,
    expectedUnits,
  )
  if (!paid) {
    throw new PlatformOrderError(422, 'transaction is not a valid payment for this order')
  }

  const client = await getPool().connect()
  let grantError: unknown = null
  try {
    await client.query('BEGIN')
    const locked = await client.query(
      `SELECT status, paid_tx FROM payment_intents
        WHERE intent_id = $1 AND purpose = $2
        FOR UPDATE`,
      [intentId, purpose],
    )
    const current = locked.rows[0]
    if (!current) throw new PlatformOrderError(404, `${purpose} order ${intentId} not found`)
    if (current.status === 'paid') {
      if (String(current.paid_tx).toLowerCase() !== txHash) {
        throw new PlatformOrderError(409, `${purpose} order is already settled by another transaction`)
      }
      await client.query('COMMIT')
      return { order, payer: paid.payer, paidTx: txHash, paidAt: paidAtIso, newlyPaid: false }
    }
    if (current.status !== 'created') {
      throw new PlatformOrderError(409, `${purpose} order is ${current.status}`)
    }

    await client.query(
      `UPDATE payment_intents
          SET status = 'paid', paid_tx = $2, paid_at = NOW(), updated_at = NOW()
        WHERE intent_id = $1 AND status = 'created'`,
      [intentId, txHash],
    )
    await onPaid(client, order).catch((err) => {
      grantError = err
      throw err
    })
    // 授予与 paid 同事务：对账脚本只把「有 paid、无 granted_at」视为异常。
    await client.query(
      `UPDATE payment_intents SET granted_at = NOW(), updated_at = NOW()
        WHERE intent_id = $1`,
      [intentId],
    )
    await client.query('COMMIT')

    log.info(`${purpose} order paid: tenant=${order.tenant_id} intent=${intentId} tx=${txHash} payer=${paid.payer}`)
    return { order, payer: paid.payer, paidTx: txHash, paidAt: new Date().toISOString(), newlyPaid: true }
  } catch (err) {
    try {
      await client.query('ROLLBACK')
    } catch {
      // 连接已失效时忽略回滚错误，保留原始异常
    }
    if (grantError) {
      // 付款已上链但授予失败：订单会停留在 created，由对账/人工补发。
      const message = grantError instanceof Error ? grantError.message : String(grantError)
      const payload = { intentId, purpose, tenantId: order.tenant_id, error: message }
      void sendAlert('platform.order_grant_failed', payload, {
        dedupeKey: `order_grant_failed:${intentId}`,
        dedupeMs: 3_600_000,
      })
      // 买家也需要知道「钱付了但没到账」，推送到其自己的 Webhook 订阅。
      const alerts = tenantAlertsPort()
      void alerts.notifyTenant(order.tenant_id, 'order.grant_failed', payload, `grant_failed:${intentId}`)
    }
    if (err instanceof PlatformOrderError) throw err
    if (isUniqueViolation(err)) {
      throw new PlatformOrderError(409, 'this transaction has already been used for another order')
    }
    throw err
  } finally {
    client.release()
  }
}

function isUniqueViolation(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: string }).code === '23505'
}
