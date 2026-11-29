// ---------------------------------------------------------------------------
// Actora Gateway — 订单地址存款对账（D10）
// ---------------------------------------------------------------------------
// 口径（docs/DEPOSIT_ADDRESS_DESIGN.md §11）：
//   Σ已核销 expected_units == Σ地址入账 == Σswept_units + 在途余额
// 网关不保存「地址入账」流水，因此逐地址用「链上当前余额 + 归集台账」近似
// 右侧，与订单应得金额比对：
//   · shortfall：余额 + 已归集 < expected（少付 / 未到账 / 台账漏记）
//   · excess   ：余额 + 已归集 > expected（多付 / 串单）
//
// 只读、不自动补偿；差异一律人工核查。CLI: scripts/reconcile-deposits.ts。
// ---------------------------------------------------------------------------

import { getPool } from '../lib/db'
import { isEvmAddress } from '../lib/address'
import { isSettlementChain, type SettlementChain } from '../lib/stablecoins'
import { chainDataReader } from './chain-data-reader'

export type DepositReconcileDiscrepancyType = 'shortfall' | 'excess'

export interface DepositReconcileDiscrepancy {
  type: DepositReconcileDiscrepancyType
  intentId: string
  chain: SettlementChain
  address: string
  /** 订单应得（最小单位）。 */
  expectedUnits: string
  /** 归集台账累计（最小单位）。 */
  sweptUnits: string
  /** 链上当前余额（最小单位）。 */
  balanceUnits: string
  /** expected - swept - balance；正数为缺口，负数为超出。 */
  diffUnits: string
}

export interface DepositReconcileResult {
  checked: number
  skipped: number
  totals: {
    expectedUnits: string
    sweptUnits: string
    balanceUnits: string
  }
  discrepancies: DepositReconcileDiscrepancy[]
}

/** pg Pool 的最小查询接口，便于单测注入。 */
export interface DepositReconcileExecutor {
  query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }>
}

export interface DepositReconcileDeps {
  executor: DepositReconcileExecutor
  getBalance: (chain: SettlementChain, token: string, owner: string) => Promise<bigint>
}

/** NUMERIC → 原子单位（取整数部分；代币最小单位不存在小数）。 */
function toUnits(raw: unknown): bigint {
  const text = String(raw ?? '0').trim()
  const integer = text.split('.')[0] || '0'
  try {
    return BigInt(integer)
  } catch {
    return 0n
  }
}

/** 对已核销的买包 / 套餐订单地址做一次全量对账（只读）。 */
export async function reconcileDeposits(
  deps: DepositReconcileDeps = {
    executor: getPool(),
    getBalance: (chain, token, owner) => chainDataReader.getErc20Balance(chain, token, owner),
  },
): Promise<DepositReconcileResult> {
  const { rows } = await deps.executor.query(
    `SELECT da.intent_id, da.chain, da.address,
            da.swept_units::text AS swept_units,
            pi.expected_units::text AS expected_units,
            pi.metadata->>'assetAddress' AS token_address
       FROM deposit_addresses da
       JOIN payment_intents pi ON pi.intent_id = da.intent_id
      WHERE pi.status = 'paid'
        AND pi.purpose IN ('pack', 'plan')
      ORDER BY da.created_at`,
  )

  const result: DepositReconcileResult = {
    checked: 0,
    skipped: 0,
    totals: { expectedUnits: '0', sweptUnits: '0', balanceUnits: '0' },
    discrepancies: [],
  }
  let expectedTotal = 0n
  let sweptTotal = 0n
  let balanceTotal = 0n

  for (const row of rows) {
    const chain = String(row.chain ?? '')
    const address = String(row.address ?? '').toLowerCase()
    const tokenAddress = String(row.token_address ?? '').toLowerCase()
    if (!isSettlementChain(chain) || !isEvmAddress(address) || !isEvmAddress(tokenAddress)) {
      result.skipped += 1
      continue
    }

    let balance: bigint
    try {
      balance = await deps.getBalance(chain, tokenAddress, address)
    } catch {
      result.skipped += 1
      continue
    }

    const expected = toUnits(row.expected_units)
    const swept = toUnits(row.swept_units)
    const diff = expected - swept - balance

    result.checked += 1
    expectedTotal += expected
    sweptTotal += swept
    balanceTotal += balance

    if (diff === 0n) continue
    result.discrepancies.push({
      type: diff > 0n ? 'shortfall' : 'excess',
      intentId: String(row.intent_id),
      chain,
      address,
      expectedUnits: expected.toString(),
      sweptUnits: swept.toString(),
      balanceUnits: balance.toString(),
      diffUnits: diff.toString(),
    })
  }

  result.totals = {
    expectedUnits: expectedTotal.toString(),
    sweptUnits: sweptTotal.toString(),
    balanceUnits: balanceTotal.toString(),
  }
  return result
}
