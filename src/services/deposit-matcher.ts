// ---------------------------------------------------------------------------
// Actora Gateway — 收款地址扫链匹配（纯函数）
// ---------------------------------------------------------------------------
// 规则见 docs/DEPOSIT_ADDRESS_DESIGN.md §7.2。与 IO 分离，便于单测覆盖
// 「足额 / 少付 / 错链 / 错币 / 超期到账 / 确认数不足」全部分支。
// ---------------------------------------------------------------------------

import type { SettlementChain } from '../lib/stablecoins'
import type { KeelWalletTransaction } from './keel-wallet'

/** 仍在等款的邮箱订单（扫链输入快照）。 */
export interface ActiveDepositOrder {
  intentId: string
  purpose: 'plan' | 'pack'
  chain: SettlementChain
  /** 订单专属地址（小写）。 */
  address: string
  /** 应付代币合约地址（小写）。 */
  assetAddress: string
  /** 结算资产符号（写 `unmatched_deposits` 用）。 */
  assetSymbol: string
  expectedUnits: bigint
  expiresAt: Date
}

export type DepositMatch =
  | { kind: 'pending' }
  | { kind: 'credit'; order: ActiveDepositOrder; deposit: KeelWalletTransaction }
  | { kind: 'late'; order: ActiveDepositOrder; deposit: KeelWalletTransaction }
  | { kind: 'underpaid'; order: ActiveDepositOrder; deposit: KeelWalletTransaction }
  | { kind: 'wrong_chain'; order: ActiveDepositOrder; deposit: KeelWalletTransaction }
  | { kind: 'wrong_asset'; order: ActiveDepositOrder; deposit: KeelWalletTransaction }

/**
 * 单笔流水 → 匹配结果。
 * @param confirmations 该链要求的确认数；不足时返回 `pending`（内存态，不落库）。
 */
export function matchDeposit(params: {
  deposit: KeelWalletTransaction
  orders: ActiveDepositOrder[]
  confirmations: number
  now: Date
}): DepositMatch {
  const { deposit, orders, confirmations, now } = params
  // EVM 三链可能同址：同一地址上可能挂着别的链的订单，优先同链订单，
  // 避免「同链足额」被当成错链。
  const matched = orders.filter((o) => o.address === deposit.to)
  if (matched.length === 0) return { kind: 'pending' }
  const order = matched.find((o) => o.chain === deposit.chain) ?? matched[0]

  if (order.chain !== deposit.chain) {
    return { kind: 'wrong_chain', order, deposit }
  }
  if (order.assetAddress !== deposit.token) {
    return { kind: 'wrong_asset', order, deposit }
  }
  if (deposit.confirmations < confirmations) {
    return { kind: 'pending' }
  }

  let units: bigint
  try {
    units = BigInt(deposit.amount)
  } catch {
    return { kind: 'pending' }
  }

  const expired = order.expiresAt.getTime() <= now.getTime()
  if (units < order.expectedUnits) {
    // 少付：有效期内等用户补足；过期后落 unmatched 人工处理。
    return expired ? { kind: 'underpaid', order, deposit } : { kind: 'pending' }
  }
  // 足额但地址已过期：不复活订单，落 late。
  return expired ? { kind: 'late', order, deposit } : { kind: 'credit', order, deposit }
}

/** 各链核销确认数。 */
export function requiredConfirmations(
  chain: SettlementChain,
  values: { bsc: number; ethereum: number; base: number },
): number {
  return values[chain]
}
