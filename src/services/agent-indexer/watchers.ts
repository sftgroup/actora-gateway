// ---------------------------------------------------------------------------
// Actora Gateway — Agent Indexer / watcher orchestration
// ---------------------------------------------------------------------------
// Single public surface for starting/stopping the indexer watchers. The
// identity / plan / subscription starters stay distinct so callers keep their
// existing startup order and semantics.
// ---------------------------------------------------------------------------

import { indexerOwner } from './runtime'
import { startAgentTransferWatchers } from './identity-watcher'
import { reconcileAllAgentOwners } from './reconcile'

export { startPlanSyncWatchers } from './plan-watcher'
export { startSubscriptionSyncWatchers } from './subscription-watcher'
export { stopSyncPollers } from './runtime'

export function startAgentSyncWatchers(): void {
  // P0-1：pm2 cluster 下只有 0 号实例轮询（与 subscription watcher 同口径）。
  if (!indexerOwner()) {
    console.log('[agent-indexer] non-primary instance — agent Transfer watcher skipped')
    return
  }

  startAgentTransferWatchers()

  // 启动对账：事件只覆盖进程在线期间，先用链上 owner 校正已有行（修复历史滞后）。
  // 集群下仅 0 号实例执行，避免 N 份重复的 ownerOf 请求。
  if (!indexerOwner()) return
  void reconcileAllAgentOwners()
    .then(({ checked, fixed }) => {
      if (checked > 0) console.log(`[agent-indexer] Owner reconcile: ${fixed}/${checked} rows updated`)
    })
    .catch(err => console.error('[agent-indexer] Owner reconcile failed:', (err as Error).message))
}
