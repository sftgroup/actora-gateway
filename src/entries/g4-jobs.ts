// ---------------------------------------------------------------------------
// Actora G4 — 后台守护进程（支付与商业化）
// ---------------------------------------------------------------------------
// P6-1c：自 u1-jobs.ts 拆出 G4 守护（x402 容量 / 入金告警 / 订单对账 /
// listing 对账 / 入金扫链归集 / Keel 状态）。启动顺序、开关、isPrimaryInstance
// 守卫（由各 start* 内部处理）与失败日志口径照搬原实现；
// 动态 import 发生在装配层（entries/），不计跨域边。
// ---------------------------------------------------------------------------

import { config } from '../config'

/** 启动 G4 全部后台工作（fire-and-forget，各任务自调度 / 自行 console.error）。 */
export function startJobs(): void {
  // Keel 次数包余量 + settler 水位告警
  import('../services/x402-capacity-monitor').then(({ startX402CapacityMonitor }) => {
    startX402CapacityMonitor()
  }).catch(err => {
    console.error('[Actora G4] Failed to start x402 capacity monitor:', err.message)
  })

  // 入金指标（扫链滞后 / unmatched / 错链 / 建址失败）定时送告警；<=0 时自关。
  import('../services/deposit-alert-monitor').then(({ startDepositAlertMonitor }) => {
    startDepositAlertMonitor()
  }).catch(err => {
    console.error('[Actora G4] Failed to start deposit alert monitor:', err.message)
  })

  // 已支付 ↔ grant / credits 差异告警
  import('../services/platform-order-reconcile').then(({ startPlatformOrderReconcile }) => {
    startPlatformOrderReconcile()
  }).catch(err => {
    console.error('[Actora G4] Failed to start platform order reconcile:', err.message)
  })

  // Keel 侧条目被删除/改状态时同步收款方状态（未就绪即 409）
  import('../services/x402-listing-reconcile').then(({ startX402ListingReconcile }) => {
    startX402ListingReconcile()
  }).catch(err => {
    console.error('[Actora G4] Failed to start x402 listing reconcile:', err.message)
  })

  // 订单专属收款地址（D4/D5）：建址能力必须在所有实例注入（下单路由会用），
  // 扫链 worker / 归集只由 0 号实例跑。开关关闭时整段不生效。
  if (config.depositAddressesEnabled) {
    import('../services/keel-deposit-provider').then(({ installDepositAddressProvider }) => {
      if (!installDepositAddressProvider()) {
        console.warn('[Actora G4] DEPOSIT_ADDRESSES_ENABLED=true but KEEL_WALLET_API_KEY missing; email crypto orders will 503')
      }
    }).catch(err => {
      console.error('[Actora G4] Failed to install deposit address provider:', err.message)
    })

    import('../services/deposit-scanner').then(({ startDepositScanner }) => {
      startDepositScanner()
    }).catch(err => {
      console.error('[Actora G4] Failed to start deposit scanner:', err.message)
    })

    import('../services/deposit-sweep').then(({ startDepositSweep }) => {
      startDepositSweep()
    }).catch(err => {
      console.error('[Actora G4] Failed to start deposit sweep:', err.message)
    })
  }

  // Keel RPC 配额水位监控（每 worker 一次 GET/interval；快照经 /health 暴露）
  import('../services/keel-status').then(({ startKeelStatusMonitor }) => {
    startKeelStatusMonitor()
  }).catch(err => {
    console.error('[Actora G4] Failed to start keel status monitor:', err.message)
  })
}

/** 停止带显式 stop() 钩子的 G4 守护进程（keel-status 无 stop，随进程退出）。 */
export function stopJobs(): Promise<unknown> {
  return Promise.allSettled([
    import('../services/x402-capacity-monitor').then(({ stopX402CapacityMonitor }) => stopX402CapacityMonitor()),
    import('../services/deposit-alert-monitor').then(({ stopDepositAlertMonitor }) => stopDepositAlertMonitor()),
    import('../services/platform-order-reconcile').then(({ stopPlatformOrderReconcile }) => stopPlatformOrderReconcile()),
    import('../services/x402-listing-reconcile').then(({ stopX402ListingReconcile }) => stopX402ListingReconcile()),
    import('../services/deposit-scanner').then(({ stopDepositScanner }) => stopDepositScanner()),
    import('../services/deposit-sweep').then(({ stopDepositSweep }) => stopDepositSweep()),
  ])
}
