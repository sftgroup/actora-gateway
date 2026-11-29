// ---------------------------------------------------------------------------
// Actora G2 — 后台守护进程（Agent 身份与市场）
// ---------------------------------------------------------------------------
// P6-1c：自 u1-jobs.ts 拆出 G2 守护（endpoint-probe-scheduler / agent-discovery /
// agent-indexer）。启动顺序、isPrimaryInstance 守卫、开关与失败日志口径照搬原实现；
// 动态 import 发生在装配层（entries/），不计跨域边。
// ---------------------------------------------------------------------------

import { config } from '../config'
import { isPrimaryInstance } from '../lib/instance'

/** 启动 G2 全部后台工作（fire-and-forget，各任务自调度 / 自行 console.error）。 */
export function startJobs(): void {
  // 端点按时重探（069）：失败置 failed + 24h 冷却
  import('../services/endpoint-probe-scheduler').then(({ startEndpointProbeScheduler }) => {
    startEndpointProbeScheduler()
  }).catch(err => {
    console.error('[Actora G2] Failed to start endpoint probe scheduler:', err.message)
  })

  // Agent 发现（链上/目录增量）
  import('../services/agent-discovery').then(({ startAgentDiscovery }) => {
    startAgentDiscovery()
  }).catch(err => {
    console.error('[Actora G2] Failed to start agent discovery:', err.message)
  })

  // ── agent-indexer（watcher + 历史回填 + 全量兜底）──────────────────────
  // 整个 indexer 只由 0 号实例执行；AGENT_INDEXER_ENABLED=false 时整体不启动。
  if (!config.agentIndexerEnabled) {
    console.log('[Actora G2] Agent indexer disabled (AGENT_INDEXER_ENABLED=false)')
    return
  }
  if (!isPrimaryInstance()) {
    console.log('[Actora G2] Agent indexer skipped on this worker (NODE_APP_INSTANCE=' + process.env.NODE_APP_INSTANCE + ')')
    return
  }
  import('../services/agent-indexer').then(({ startAgentSyncWatchers, startPlanSyncWatchers, startSubscriptionSyncWatchers, syncPlanHistory, syncSubscriptionHistory, syncAgents }) => {
    startAgentSyncWatchers()
    startPlanSyncWatchers()
    startSubscriptionSyncWatchers()

    // Backfill plans / chain_subscriptions from event history (non-blocking).
    // 两者串行：每个回填都是连续 eth_getLogs，并行会抢同一个 provider key 配额。
    syncPlanHistory()
      .catch(err => console.error('[Actora G2] Plan history sync failed:', err.message))
      .then(() => syncSubscriptionHistory())
      .catch(err => console.error('[Actora G2] Subscription history sync failed:', err.message))

    // Full-sync fallback timer (keeps agents table consistent if events are missed)
    if (config.agentsSyncIntervalSec > 0) {
      setInterval(() => {
        syncAgents().then(({ synced, total }) => {
          if (synced > 0) console.log(`[agent-indexer] Fallback full sync: ${synced}/${total}`)
        }).catch(err =>
          console.error('[agent-indexer] Fallback full sync failed:', err.message)
        )
      }, config.agentsSyncIntervalSec * 1000)
      console.log(`[Actora G2] Agent full-sync fallback every ${config.agentsSyncIntervalSec}s`)
    }
  }).catch(err => {
    console.error('[Actora G2] Failed to start agent sync watcher:', err.message)
  })
}

/** 停止带显式 stop() 钩子的 G2 守护进程。 */
export function stopJobs(): Promise<unknown> {
  return Promise.allSettled([
    import('../services/endpoint-probe-scheduler').then(({ stopEndpointProbeScheduler }) => stopEndpointProbeScheduler()),
    import('../services/agent-discovery').then(({ stopAgentDiscovery }) => stopAgentDiscovery()),
  ])
}
