// ---------------------------------------------------------------------------
// Actora U1 — 后台守护进程（G2 + G4）
// ---------------------------------------------------------------------------
// P4-1：随 U1（G2+G4）发布单元独立部署，守护进程从主站 background-jobs 拆出。
// `isPrimaryInstance()` 守卫、开关、启动顺序与失败日志口径照搬原实现；
// 动态 import 发生在装配层（entries/），不计跨域边。
//
// 与 docs/PUBLISH_UNIT_PLAN.md §6.2「U1 14 个守护进程」的映射（口径说明）：
//   · agent-indexer/{poller,logs,subscriptions,plans} → startAgentSyncWatchers /
//     startPlanSyncWatchers / startSubscriptionSyncWatchers + 历史回填 + 全量兜底
//   · agent-discovery           → startAgentDiscovery
//   · endpoint-probe-scheduler   → startEndpointProbeScheduler
//   · sandbox-probe             → 非独立定时器（随 endpoint-probe / 沙盒路由按需触发）
//   · x402-capacity-monitor      → startX402CapacityMonitor
//   · deposit-alert-monitor      → startDepositAlertMonitor
//   · platform-order-reconcile   → startPlatformOrderReconcile
//   · x402-listing-reconcile     → startX402ListingReconcile
//   · deposit-{scanner,sweep}    → installDepositAddressProvider + startDepositScanner / startDepositSweep
//   · keel-status                → startKeelStatusMonitor
//   · task-billing              → 非定时器（请求驱动的计费入口，随 G4 路由）
// ---------------------------------------------------------------------------

import { config } from '../config'
import { isPrimaryInstance } from '../lib/instance'

/**
 * 启动 U1 全部后台工作。Fire-and-forget：各任务自调度、自行 console.error 报错，
 * 调用方不 await（与原 startBackgroundJobs 语义一致）。
 */
export function startJobs(): void {
  // ── G2 ────────────────────────────────────────────────────────────────
  // 端点按时重探（069）：失败置 failed + 24h 冷却
  import('../services/endpoint-probe-scheduler').then(({ startEndpointProbeScheduler }) => {
    startEndpointProbeScheduler()
  }).catch(err => {
    console.error('[Actora U1] Failed to start endpoint probe scheduler:', err.message)
  })

  // ── G4 ────────────────────────────────────────────────────────────────
  // Keel 次数包余量 + settler 水位告警（必须在 agent-indexer 提前 return 之前注册）
  import('../services/x402-capacity-monitor').then(({ startX402CapacityMonitor }) => {
    startX402CapacityMonitor()
  }).catch(err => {
    console.error('[Actora U1] Failed to start x402 capacity monitor:', err.message)
  })

  // 入金指标（扫链滞后 / unmatched / 错链 / 建址失败）定时送告警；<=0 时自关。
  import('../services/deposit-alert-monitor').then(({ startDepositAlertMonitor }) => {
    startDepositAlertMonitor()
  }).catch(err => {
    console.error('[Actora U1] Failed to start deposit alert monitor:', err.message)
  })

  // 已支付 ↔ grant / credits 差异告警
  import('../services/platform-order-reconcile').then(({ startPlatformOrderReconcile }) => {
    startPlatformOrderReconcile()
  }).catch(err => {
    console.error('[Actora U1] Failed to start platform order reconcile:', err.message)
  })

  // Keel 侧条目被删除/改状态时同步收款方状态（未就绪即 409）
  import('../services/x402-listing-reconcile').then(({ startX402ListingReconcile }) => {
    startX402ListingReconcile()
  }).catch(err => {
    console.error('[Actora U1] Failed to start x402 listing reconcile:', err.message)
  })

  // 订单专属收款地址（D4/D5）：建址能力必须在所有实例注入（下单路由会用），
  // 扫链 worker / 归集只由 0 号实例跑。开关关闭时整段不生效。
  if (config.depositAddressesEnabled) {
    import('../services/keel-deposit-provider').then(({ installDepositAddressProvider }) => {
      if (!installDepositAddressProvider()) {
        console.warn('[Actora U1] DEPOSIT_ADDRESSES_ENABLED=true but KEEL_WALLET_API_KEY missing; email crypto orders will 503')
      }
    }).catch(err => {
      console.error('[Actora U1] Failed to install deposit address provider:', err.message)
    })

    import('../services/deposit-scanner').then(({ startDepositScanner }) => {
      startDepositScanner()
    }).catch(err => {
      console.error('[Actora U1] Failed to start deposit scanner:', err.message)
    })

    import('../services/deposit-sweep').then(({ startDepositSweep }) => {
      startDepositSweep()
    }).catch(err => {
      console.error('[Actora U1] Failed to start deposit sweep:', err.message)
    })
  }

  // Keel RPC 配额水位监控（每 worker 一次 GET/interval；快照经 /health 暴露）
  import('../services/keel-status').then(({ startKeelStatusMonitor }) => {
    startKeelStatusMonitor()
  }).catch(err => {
    console.error('[Actora U1] Failed to start keel status monitor:', err.message)
  })

  // Agent 发现（链上/目录增量）
  import('../services/agent-discovery').then(({ startAgentDiscovery }) => {
    startAgentDiscovery()
  }).catch(err => {
    console.error('[Actora U1] Failed to start agent discovery:', err.message)
  })

  // ── G2：agent-indexer（watcher + 历史回填 + 全量兜底）──────────────────
  // 整个 indexer 只由 0 号实例执行；AGENT_INDEXER_ENABLED=false 时整体不启动。
  if (!config.agentIndexerEnabled) {
    console.log('[Actora U1] Agent indexer disabled (AGENT_INDEXER_ENABLED=false)')
    return
  }
  if (!isPrimaryInstance()) {
    console.log('[Actora U1] Agent indexer skipped on this worker (NODE_APP_INSTANCE=' + process.env.NODE_APP_INSTANCE + ')')
    return
  }
  import('../services/agent-indexer').then(({ startAgentSyncWatchers, startPlanSyncWatchers, startSubscriptionSyncWatchers, syncPlanHistory, syncSubscriptionHistory, syncAgents }) => {
    startAgentSyncWatchers()
    startPlanSyncWatchers()
    startSubscriptionSyncWatchers()

    // Backfill plans / chain_subscriptions from event history (non-blocking)。
    // 两者串行：每个回填都是连续 eth_getLogs，并行会抢同一个 provider key 配额。
    syncPlanHistory()
      .catch(err => console.error('[Actora U1] Plan history sync failed:', err.message))
      .then(() => syncSubscriptionHistory())
      .catch(err => console.error('[Actora U1] Subscription history sync failed:', err.message))

    // Full-sync fallback timer (keeps agents table consistent if events are missed)
    if (config.agentsSyncIntervalSec > 0) {
      setInterval(() => {
        syncAgents().then(({ synced, total }) => {
          if (synced > 0) console.log(`[agent-indexer] Fallback full sync: ${synced}/${total}`)
        }).catch(err =>
          console.error('[agent-indexer] Fallback full sync failed:', err.message)
        )
      }, config.agentsSyncIntervalSec * 1000)
      console.log(`[Actora U1] Agent full-sync fallback every ${config.agentsSyncIntervalSec}s`)
    }
  }).catch(err => {
    console.error('[Actora U1] Failed to start agent sync watcher:', err.message)
  })
}

/** 停止带显式 stop() 钩子的 U1 守护进程（顺序与原实现一致）。 */
export function stopJobs(): Promise<unknown> {
  return Promise.allSettled([
    import('../services/endpoint-probe-scheduler').then(({ stopEndpointProbeScheduler }) => stopEndpointProbeScheduler()),
    import('../services/x402-capacity-monitor').then(({ stopX402CapacityMonitor }) => stopX402CapacityMonitor()),
    import('../services/deposit-alert-monitor').then(({ stopDepositAlertMonitor }) => stopDepositAlertMonitor()),
    import('../services/platform-order-reconcile').then(({ stopPlatformOrderReconcile }) => stopPlatformOrderReconcile()),
    import('../services/x402-listing-reconcile').then(({ stopX402ListingReconcile }) => stopX402ListingReconcile()),
    import('../services/deposit-scanner').then(({ stopDepositScanner }) => stopDepositScanner()),
    import('../services/deposit-sweep').then(({ stopDepositSweep }) => stopDepositSweep()),
    import('../services/agent-discovery').then(({ stopAgentDiscovery }) => stopAgentDiscovery()),
  ])
}
