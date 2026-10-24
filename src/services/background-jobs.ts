// ---------------------------------------------------------------------------
// Background jobs — process-lifetime workers and timers.
//
// Extracted from index.ts so the entry point stays "assemble + start".
// Startup order, fire-and-forget semantics, intervals, log prefixes and error
// handling are intentionally identical to the previous inline sequence.
// ---------------------------------------------------------------------------

import { config } from '../config'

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

  // Start agent sync event watcher (incremental on-chain updates)
  import('./agent-indexer').then(({ startAgentSyncWatchers, startPlanSyncWatchers, startSubscriptionSyncWatchers, syncPlanHistory, syncSubscriptionHistory, syncAgents }) => {
    startAgentSyncWatchers()
    startPlanSyncWatchers()
    startSubscriptionSyncWatchers()

    // Backfill plans table from PlanCreated history (non-blocking)
    syncPlanHistory().catch(err =>
      console.error('[Actora Gateway] Plan history sync failed:', err.message)
    )

    // Backfill chain_subscriptions from SubscriptionCreated history (non-blocking)
    syncSubscriptionHistory().catch(err =>
      console.error('[Actora Gateway] Subscription history sync failed:', err.message)
    )

    // Full-sync fallback timer (keeps agents table consistent if events are missed)
    // 与 indexer 一致：仅集群 0 号实例执行，避免双份 RPC 消耗。
    const indexerInstance = process.env.NODE_APP_INSTANCE
    if (indexerInstance !== undefined && indexerInstance !== '0') {
      console.log('[Actora Gateway] Agent sync skipped on this worker (NODE_APP_INSTANCE=' + indexerInstance + ')')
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
  ])
}
