// ---------------------------------------------------------------------------
// Actora Gateway — 订单专属收款地址（Keel WaaS）
// ---------------------------------------------------------------------------
// 仅「邮箱登录」的套餐 / 买包订单分配一次性地址，有效期 1h（见
// docs/DEPOSIT_ADDRESS_DESIGN.md）。钱包登录订单继续用平台共享地址，不建址。
//
// 职责边界：
//   · 本服务只管「地址的分配与查询」，不负责建单、扫链与核销；
//   · 建址走 Provider 接口，生产实现在 `keel-deposit-provider.ts`（D3），
//     单测注入 Fake；未注入时返回 503，订单保持 created 可重试；
//   · 幂等第一道闸是本地 `deposit_addresses.intent_id` 唯一约束，不依赖远端
//     `reference`；远端重复建址只浪费配额，不会给出第二个地址。
// ---------------------------------------------------------------------------

import { getPool } from '../lib/db'
import { isEvmAddress } from '../lib/address'
import { config } from '../config'
import type { SettlementChain } from '../lib/stablecoins'
import { noteWalletCreateFailure } from './deposit-metrics'

/** 业务错误：路由层按 status 直接返回。 */
export class DepositAddressError extends Error {
  constructor(public status: number, message: string) {
    super(message)
    this.name = 'DepositAddressError'
  }
}

/** 建址能力的最小契约；生产用 Keel WaaS，测试用 Fake。 */
export interface DepositAddressProvider {
  createWallet(params: {
    chain: SettlementChain
    /** 幂等键：`intent:<intentId>`。 */
    reference: string
  }): Promise<{ walletId: string; address: string }>
}

let provider: DepositAddressProvider | null = null

/** 注入 / 清除建址实现（启动时注入 Keel，单测注入 Fake）。 */
export function setDepositAddressProvider(next: DepositAddressProvider | null): void {
  provider = next
}

/** 开关 + 灰度链双重判定；未传 chain 时只看总开关。 */
export function isDepositAddressEnabled(chain?: SettlementChain | string): boolean {
  if (!config.depositAddressesEnabled) return false
  if (!chain) return true
  return config.depositAddressChains.includes(String(chain).toLowerCase())
}

export interface DepositAddressRow {
  intent_id: string
  tenant_id: string | null
  chain: string
  provider: string
  wallet_id: string
  address: string
  asset_symbol: string
  created_at: Date
  swept_units: string
  swept_at: Date | null
  sweep_tx: string | null
}

const DEPOSIT_ADDRESS_COLUMNS = `intent_id, tenant_id::text, chain, provider, wallet_id, address,
  asset_symbol, created_at, swept_units::text, swept_at, sweep_tx`

/** 读订单地址（含归集状态）。 */
export async function getDepositAddress(intentId: string): Promise<DepositAddressRow | null> {
  const { rows } = await getPool().query(
    `SELECT ${DEPOSIT_ADDRESS_COLUMNS}
       FROM deposit_addresses
      WHERE intent_id = $1
      LIMIT 1`,
    [intentId],
  )
  return (rows[0] as DepositAddressRow | undefined) ?? null
}

/**
 * 幂等取地址：同一 intentId 重复调用返回同一地址。
 * 首次调用创建 Keel 钱包并落库，落库成功后才返回给前端。
 */
export async function ensureDepositAddress(params: {
  intentId: string
  tenantId: string
  chain: SettlementChain
  symbol: string
}): Promise<{ address: string; walletId: string; created: boolean }> {
  const { intentId, tenantId, chain, symbol } = params
  if (!isDepositAddressEnabled(chain)) {
    throw new DepositAddressError(503, 'deposit addresses are not enabled for this chain')
  }

  const existing = await getDepositAddress(intentId)
  if (existing) {
    return { address: existing.address, walletId: existing.wallet_id, created: false }
  }
  if (!provider) {
    throw new DepositAddressError(503, 'deposit address provider is not configured')
  }

  let created: { walletId: string; address: string }
  try {
    created = await provider.createWallet({ chain, reference: `intent:${intentId}` })
  } catch (err) {
    noteWalletCreateFailure()
    throw new DepositAddressError(
      503,
      `deposit address unavailable: ${err instanceof Error ? err.message : String(err)}`,
    )
  }

  const address = String(created.address ?? '').toLowerCase()
  if (!isEvmAddress(address) || !created.walletId) {
    noteWalletCreateFailure()
    throw new DepositAddressError(503, 'deposit address provider returned an invalid wallet')
  }

  try {
    const { rows } = await getPool().query(
      `INSERT INTO deposit_addresses
         (intent_id, tenant_id, chain, provider, wallet_id, address, asset_symbol)
       VALUES ($1, $2, $3, 'keel_waas', $4, $5, $6)
       ON CONFLICT (intent_id) DO NOTHING
       RETURNING ${DEPOSIT_ADDRESS_COLUMNS}`,
      [intentId, tenantId, chain, created.walletId, address, symbol],
    )
    if (rows[0]) {
      return { address, walletId: created.walletId, created: true }
    }
    // 并发建址：另一个请求先落库，以库里的地址为准。
    const winner = await getDepositAddress(intentId)
    if (!winner) throw new DepositAddressError(503, 'deposit address was not persisted')
    return { address: winner.address, walletId: winner.wallet_id, created: false }
  } catch (err) {
    if (err instanceof DepositAddressError) throw err
    // wallet_id / (chain,address) 撞唯一键 = 远端复用了地址，必须失败关闭。
    if (isUniqueViolation(err)) {
      noteWalletCreateFailure()
      throw new DepositAddressError(503, 'deposit address provider reused an address')
    }
    throw err
  }
}

export type UnmatchedDepositReason =
  | 'late'
  | 'underpaid'
  | 'wrong_chain'
  | 'wrong_asset'
  | 'duplicate'

export interface UnmatchedDepositInput {
  chain: string
  txHash: string
  logIndex?: number
  fromAddress?: string | null
  toAddress: string
  assetSymbol: string
  units: string
  intentId?: string | null
  reason: UnmatchedDepositReason
  note?: string | null
}

/** 记录未匹配入账；`(chain, tx_hash, log_index, to_address)` 唯一，重复写入静默忽略。 */
export async function recordUnmatchedDeposit(row: UnmatchedDepositInput): Promise<void> {
  await getPool().query(
    `INSERT INTO unmatched_deposits
       (chain, tx_hash, log_index, from_address, to_address, asset_symbol, units,
        intent_id, reason, note)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
     ON CONFLICT (chain, tx_hash, log_index, to_address) DO NOTHING`,
    [
      row.chain,
      row.txHash.toLowerCase(),
      row.logIndex ?? 0,
      row.fromAddress ? row.fromAddress.toLowerCase() : null,
      row.toAddress.toLowerCase(),
      row.assetSymbol,
      row.units,
      row.intentId ?? null,
      row.reason,
      row.note ?? null,
    ],
  )
}

function isUniqueViolation(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: string }).code === '23505'
}
