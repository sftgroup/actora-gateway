#!/usr/bin/env tsx
// ---------------------------------------------------------------------------
// Actora Gateway — D10 存款 / 归集对账 CLI（只读）
// ---------------------------------------------------------------------------
// 逐地址比对：订单 expected_units == swept_units + 链上当前余额。
//
// 用法：npx tsx scripts/reconcile-deposits.ts [--json]
// 退出码：0 = 无差异；2 = 发现差异（需人工核对）；1 = 执行失败。
// ---------------------------------------------------------------------------

import { closePool } from '../src/lib/db'
import { reconcileDeposits, type DepositReconcileResult } from '../src/services/deposit-reconcile'

function printHuman(result: DepositReconcileResult): void {
  console.log(
    `[reconcile-deposits] checked=${result.checked} skipped=${result.skipped} ` +
      `expected=${result.totals.expectedUnits} swept=${result.totals.sweptUnits} ` +
      `inFlight=${result.totals.balanceUnits}`,
  )
  if (result.discrepancies.length === 0) {
    console.log('[reconcile-deposits] OK')
    return
  }
  for (const d of result.discrepancies) {
    console.log(
      `  ALERT ${d.type} intent=${d.intentId} chain=${d.chain} address=${d.address} ` +
        `expected=${d.expectedUnits} swept=${d.sweptUnits} balance=${d.balanceUnits} ` +
        `diff=${d.diffUnits}`,
    )
  }
}

async function main(): Promise<void> {
  const json = process.argv.includes('--json')
  const result = await reconcileDeposits()
  if (json) console.log(JSON.stringify(result, null, 2))
  else printHuman(result)
  process.exitCode = result.discrepancies.length > 0 ? 2 : 0
}

main()
  .catch((err) => {
    console.error(`[reconcile-deposits] failed: ${err instanceof Error ? err.message : err}`)
    process.exitCode = 1
  })
  .finally(async () => {
    await closePool().catch(() => {})
  })
