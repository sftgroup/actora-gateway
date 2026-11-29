// ---------------------------------------------------------------------------
// Actora Gateway — 收款地址扫链调度（骨架）
// ---------------------------------------------------------------------------
// 单轮扫描：按链拉一次流水 → 匹配活跃邮箱订单 → 足额核销 / 异常入账。
// 依赖全部注入（DB 查询、Keel 流水、核销动作），因此本文件不直接连库；
// D5 实现时只需提供 `listActiveOrders` / `listDeposits` / `credit` 三个实现。
//
// 幂等：核销复用 `confirmPlanOrder` / `confirmPackOrder`（`paid_tx` 唯一 + 状态 CAS），
// 异常入账由 `unmatched_deposits` 唯一键去重，因此同一笔流水被多轮扫到是安全的。
// ---------------------------------------------------------------------------

import type { SettlementChain } from '../lib/stablecoins'
import type { KeelWalletTransaction } from './keel-wallet'
import { matchDeposit, type ActiveDepositOrder } from './deposit-matcher'
import { recordUnmatchedDeposit, type UnmatchedDepositReason } from './deposit-addresses'

export interface DepositScanDeps {
  /** 参与扫描的链（由 `DEPOSIT_ADDRESS_CHAINS` 决定）。 */
  chains: SettlementChain[]
  /** 各链核销确认数。 */
  confirmations: Record<SettlementChain, number>
  /** 该链仍处于 created 且未过 24h 宽限的邮箱订单。 */
  listActiveOrders(chain: SettlementChain): Promise<ActiveDepositOrder[]>
  /** 该链的托管钱包流水（Keel `transactions({ nc: true })`）。 */
  listDeposits(chain: SettlementChain): Promise<KeelWalletTransaction[]>
  /**
   * 足额入账：调 confirmPlanOrder / confirmPackOrder。
   * 返回 `'unmatched'` 表示核销被拒但已落 `unmatched_deposits`（过期 / 重复），
   * 本笔按异常计数；抛错才算本轮失败。
   */
  credit(order: ActiveDepositOrder, deposit: KeelWalletTransaction): Promise<'credited' | 'unmatched'>
}

export interface DepositScanResult {
  chains: number
  /** 仍在有效期内的订单数（0 = 只剩宽限期订单，下一轮降频）。 */
  waiting: number
  credited: number
  unmatched: number
  pending: number
  failed: number
}

const REASON_BY_KIND: Partial<Record<string, UnmatchedDepositReason>> = {
  late: 'late',
  underpaid: 'underpaid',
  wrong_chain: 'wrong_chain',
  wrong_asset: 'wrong_asset',
}

/** 跑一轮扫描；单笔失败只计数，不中断整轮。 */
export async function runDepositScanTick(
  deps: DepositScanDeps,
  now: Date = new Date(),
): Promise<DepositScanResult> {
  const result: DepositScanResult = {
    chains: 0,
    waiting: 0,
    credited: 0,
    unmatched: 0,
    pending: 0,
    failed: 0,
  }

  for (const chain of deps.chains) {
    const orders = await deps.listActiveOrders(chain)
    if (orders.length === 0) continue
    result.chains += 1
    result.waiting += orders.filter((order) => order.expiresAt.getTime() > now.getTime()).length

    const deposits = await deps.listDeposits(chain)
    for (const deposit of deposits) {
      const match = matchDeposit({
        deposit,
        orders,
        confirmations: deps.confirmations[chain],
        now,
      })
      if (match.kind === 'pending') {
        result.pending += 1
        continue
      }

      try {
        if (match.kind === 'credit') {
          const outcome = await deps.credit(match.order, deposit)
          if (outcome === 'unmatched') result.unmatched += 1
          else result.credited += 1
          continue
        }
        const reason = REASON_BY_KIND[match.kind]
        if (!reason) continue
        await recordUnmatchedDeposit({
          chain: deposit.chain,
          txHash: deposit.txHash,
          logIndex: deposit.logIndex,
          fromAddress: deposit.from || null,
          toAddress: deposit.to,
          assetSymbol: match.order.assetSymbol,
          units: deposit.amount,
          intentId: match.order.intentId,
          reason,
          note: `scan:${match.kind}`,
        })
        result.unmatched += 1
      } catch {
        result.failed += 1
      }
    }
  }

  return result
}
