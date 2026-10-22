#!/usr/bin/env tsx
// ---------------------------------------------------------------------------
// Actora Gateway — P4.6 手动对账 CLI（复用 services/reconcile-escrow.ts）
// ---------------------------------------------------------------------------
// 数据源：链上 InfraXEscrow `Charged` / `Refunded` 事件（Keel 无导出 API，
// 由 reconcile-escrow 增量同步到 aa_escrow_events）↔ aa_auto_renew.renew_log。
//
// 用法：npx tsx scripts/reconcile-escrow.ts [--json]
// 退出码：0 = 无异常 / 未启用；2 = 发现异常（需人工核对）；1 = 执行失败。
// ---------------------------------------------------------------------------

import { closePool } from '../src/lib/db'
import { runEscrowReconciliation, type EscrowReconcileResult } from '../src/services/reconcile-escrow'

function printHuman(result: EscrowReconcileResult): void {
  if (!result.enabled) {
    console.log('[reconcile-escrow] disabled (aaAutoRenewEnabled / escrow address / RPC not configured)')
    return
  }
  console.log(
    `[reconcile-escrow] enabled checked=${result.checked} accounts=${result.accounts} ` +
      `caughtUp=${result.caughtUp} lastBlock=${result.lastBlock} head=${result.headBlock} ` +
      `synced=${result.syncedEvents}`,
  )
  if (result.anomalies.length === 0) {
    console.log('[reconcile-escrow] OK')
    return
  }
  for (const a of result.anomalies) {
    console.log(
      `  ALERT ${a.kind} ${a.subscriber} agent=${a.agentId} plan=${a.planId} ` +
        `renewCount=${a.renewCount} net=${a.netWei} expected=${a.expectedWei} :: ${a.detail}`,
    )
  }
}

async function main(): Promise<void> {
  const json = process.argv.includes('--json')
  const result = await runEscrowReconciliation()
  if (json) console.log(JSON.stringify(result, null, 2))
  else printHuman(result)
  process.exitCode = result.anomalies.length > 0 ? 2 : 0
}

main()
  .catch((err) => {
    console.error(`[reconcile-escrow] failed: ${err instanceof Error ? err.message : err}`)
    process.exitCode = 1
  })
  .finally(async () => {
    await closePool().catch(() => {})
  })
