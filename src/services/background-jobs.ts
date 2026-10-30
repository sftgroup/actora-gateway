// ---------------------------------------------------------------------------
// Background jobs — process-lifetime workers and timers.
//
// Extracted from index.ts so the entry point stays "assemble + start".
// Startup order, fire-and-forget semantics, intervals, log prefixes and error
// handling are intentionally identical to the previous inline sequence.
// ---------------------------------------------------------------------------

import { config } from '../config'
import { isPrimaryInstance } from '../lib/instance'

/**
 * Start all background workers. Fire-and-forget: each job self-schedules and
 * reports its own failures via console.error; callers do not await.
 */
export function startBackgroundJobs(): void {
  // Start A2A background worker for multi-agent task processing
  import('./a2a-worker').then(({ startA2AWorker }) => {
    startA2AWorker()
    console.log('[Actora Gateway] A2A Worker started')
  }).catch(err => {
    console.error('[Actora Gateway] Failed to start A2A Worker:', err.message)
  })

  // Start schedule daemon (R10): poll due user schedules → create chat tasks
  import('./schedule-daemon').then(({ startScheduleDaemon }) => {
    startScheduleDaemon()
  }).catch(err => {
    console.error('[Actora Gateway] Failed to start schedule daemon:', err.message)
  })

  // Start ERC-4337 auto-renew daemon (t9): due-subscription scan → session-key UserOps
  import('./aa-autorenew').then(({ startAutoRenewDaemon }) => {
    startAutoRenewDaemon()
  }).catch(err => {
    console.error('[Actora Gateway] Failed to start auto-renew daemon:', err.message)
  })

  // Start escrow billing reconciliation (e5): sync Charged/Refunded → reconcile renew_log
  import('./reconcile-escrow').then(({ startEscrowReconciler }) => {
    startEscrowReconciler()
  }).catch(err => {
    console.error('[Actora Gateway] Failed to start escrow reconciler:', err.message)
  })

  // Start webhook retry dispatcher (065): 回执事件投递失败后的退避重试
  import('./webhooks').then(({ startWebhookDispatcher }) => {
    startWebhookDispatcher()
  }).catch(err => {
    console.error('[Actora Gateway] Failed to start webhook dispatcher:', err.message)
  })

  // Start reputation bucket refresher (066): 回执 / 结算 / 评价 → 声誉三态，5 分钟一轮
  import('./reputation-buckets').then(({ startReputationBucketRefresher }) => {
    startReputationBucketRefresher()
  }).catch(err => {
    console.error('[Actora Gateway] Failed to start reputation bucket refresher:', err.message)
  })

  // Start endpoint probe scheduler (069): 端点按时重探，失败置 failed + 24h 冷却
  import('./endpoint-probe-scheduler').then(({ startEndpointProbeScheduler }) => {
    startEndpointProbeScheduler()
  }).catch(err => {
    console.error('[Actora Gateway] Failed to start endpoint probe scheduler:', err.message)
  })

  // Start agent sync event watcher (incremental on-chain updates)
  import('./agent-indexer').then(({ startAgentSyncWatchers, startPlanSyncWatchers, startSubscriptionSyncWatchers, syncPlanHistory, syncSubscriptionHistory, syncAgents }) => {
    startAgentSyncWatchers()
    startPlanSyncWatchers()
    startSubscriptionSyncWatchers()

    // Backfill plans / chain_subscriptions from event history (non-blocking)。
    // 两者串行执行：每个回填都是连续 eth_getLogs，并行会同时抢同一个 provider key
    // 的 60 rpm 配额，触发 RPM_EXHAUSTED，连紧随其后的 getPlan/getSubscription 也会失败。
    syncPlanHistory()
      .catch(err => console.error('[Actora Gateway] Plan history sync failed:', err.message))
      .then(() => syncSubscriptionHistory())
      .catch(err => console.error('[Actora Gateway] Subscription history sync failed:', err.message))

    // Full-sync fallback timer (keeps agents table consistent if events are missed)
    // 与 indexer 一致：仅集群 0 号实例执行，避免双份 RPC 消耗。
    if (!isPrimaryInstance()) {
      console.log('[Actora Gateway] Agent sync skipped on this worker (NODE_APP_INSTANCE=' + process.env.NODE_APP_INSTANCE + ')')
      return
    }
    if (config.agentsSyncIntervalSec > 0) {
      setInterval(() => {
        syncAgents().then(({ synced, total }) => {
          if (synced > 0) console.log(`[agent-indexer] Fallback full sync: ${synced}/${total}`)
        }).catch(err =>
          console.error('[agent-indexer] Fallback full sync failed:', err.message)
        )
      }, config.agentsSyncIntervalSec * 1000)
      console.log(`[Actora Gateway] Agent full-sync fallback every ${config.agentsSyncIntervalSec}s`)
    }
  }).catch(err => {
    console.error('[Actora Gateway] Failed to start agent sync watcher:', err.message)
  })
}

/**
 * Stop the background workers that expose an explicit stop() hook.
 *
 * Mirrors the original SIGTERM/SIGINT cleanup exactly: same jobs, same order,
 * and no new teardown for jobs that never had one (the escrow reconciler and
 * the agent-indexer fallback interval are left running). The x402 ledger
 * reconciler is gone — the prepaid balance ledger was retired (2026-10-23).
 */
export function stopBackgroundJobs(): Promise<unknown> {
  return Promise.allSettled([
    import('./a2a-worker').then(({ stopA2AWorker }) => stopA2AWorker()),
    import('./schedule-daemon').then(({ stopScheduleDaemon }) => stopScheduleDaemon()),
    import('./aa-autorenew').then(({ stopAutoRenewDaemon }) => stopAutoRenewDaemon()),
    import('./webhooks').then(({ stopWebhookDispatcher }) => stopWebhookDispatcher()),
    import('./reputation-buckets').then(({ stopReputationBucketRefresher }) => stopReputationBucketRefresher()),
    import('./endpoint-probe-scheduler').then(({ stopEndpointProbeScheduler }) => stopEndpointProbeScheduler()),
  ])
}
