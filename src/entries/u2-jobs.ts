// ---------------------------------------------------------------------------
// Actora U2 — 后台守护进程（G3 + G5）
// ---------------------------------------------------------------------------
// P4-2：随 U2（G3+G5）发布单元独立部署，守护进程从 U0 壳（services/
// background-jobs.ts + index.ts 的两项信誉任务）整体迁入。
// 启动顺序、fire-and-forget、开关与异常口径照搬原实现；
// 动态 import 发生在装配层（entries/），不计跨域边。
//
// 6 个守护：
//   · services/a2a-worker.startA2AWorker（+ stopA2AWorker）
//   · services/schedule-daemon.startScheduleDaemon（+ stopScheduleDaemon）
//   · services/webhooks.startWebhookDispatcher / stopWebhookDispatcher
//   · services/reputation-buckets.startReputationBucketRefresher / stop…
//   · services/reputation-indexer.startReputationIndexer（返回 Timeout，无 stop 导出）
//   · services/reputation-mirror.startReputationMirror / stopReputationMirror
// U0 壳在 P4_ENABLE_UNITS 含 u2 时不再启动这 6 个（禁止双跑）。
//
// 实例守卫（NODE_APP_INSTANCE）、A2A_WORKER_ENABLED 与各 *_INTERVAL_SEC<=0 的
// 关闭开关原样保留：它们位于各 start* 函数内部，这里按原样调用、不改写、不重复判断。
// U2 单实例部署；若多实例运行，非 0 号实例由各 start* 自行跳过。
// ---------------------------------------------------------------------------

// 声誉索引器无 stop 导出，启动时捕获其 Timeout，由 stopJobs() clearInterval 关闭。
// 声明置于 startJobs() 之前，避免使用点先于声明（TDZ 隐患）。
let indexerTimer: NodeJS.Timeout | null = null

/**
 * 启动 U2 全部后台工作。Fire-and-forget：各任务自调度、自行 console.error
 * 报错，调用方不 await（与原 startBackgroundJobs 语义一致）。
 */
export function startJobs(): void {
  // ── G3 ────────────────────────────────────────────────────────────────
  // A2A 多 Agent 任务处理（仅 0 号实例 + A2A_WORKER_ENABLED，判断在 startA2AWorker 内）
  import('../services/a2a-worker').then(({ startA2AWorker }) => {
    startA2AWorker()
  }).catch(err => {
    console.error('[Actora U2] Failed to start A2A Worker:', err.message)
  })

  // 定时任务守护（R10）：轮询到期 schedule → 创建 chat task
  import('../services/schedule-daemon').then(({ startScheduleDaemon }) => {
    startScheduleDaemon()
  }).catch(err => {
    console.error('[Actora U2] Failed to start schedule daemon:', err.message)
  })

  // ── G5 ────────────────────────────────────────────────────────────────
  // webhook 投递失败后的退避重试（065）
  import('../services/webhooks').then(({ startWebhookDispatcher }) => {
    startWebhookDispatcher()
  }).catch(err => {
    console.error('[Actora U2] Failed to start webhook dispatcher:', err.message)
  })

  // 回执 / 结算 / 评价 → 声誉三态，5 分钟一轮（066）
  import('../services/reputation-buckets').then(({ startReputationBucketRefresher }) => {
    startReputationBucketRefresher()
  }).catch(err => {
    console.error('[Actora U2] Failed to start reputation bucket refresher:', err.message)
  })

  // 声誉索引（定时索引 + 白名单快照）。该函数返回 Timeout，无 stop 导出，
  // 故在此捕获，交由 stopJobs() clearInterval 关闭。
  import('../services/reputation-indexer').then(({ startReputationIndexer }) => {
    indexerTimer = startReputationIndexer()
  }).catch(err => {
    console.error('[Actora U2] Failed to start reputation indexer:', err.message)
  })

  // 声誉镜像补偿（链上 → DB）。退役时经 stopReputationMirror() 关闭。
  import('../services/reputation-mirror').then(({ startReputationMirror }) => {
    startReputationMirror()
  }).catch(err => {
    console.error('[Actora U2] Failed to start reputation mirror:', err.message)
  })
}

/**
 * 停止 U2 守护进程。由 entries/u2.ts 的 shutdown 调用（U2 单实例）。
 * reputation-indexer 无 stop 导出，这里清掉 start 时捕获的定时器；
 * reputation-mirror 必须经 stopReputationMirror() 关闭（退役钩子接入 shutdown）。
 */
export function stopJobs(): Promise<unknown> {
  if (indexerTimer) {
    clearInterval(indexerTimer)
    indexerTimer = null
  }
  return Promise.allSettled([
    import('../services/a2a-worker').then(({ stopA2AWorker }) => stopA2AWorker()),
    import('../services/schedule-daemon').then(({ stopScheduleDaemon }) => stopScheduleDaemon()),
    import('../services/webhooks').then(({ stopWebhookDispatcher }) => stopWebhookDispatcher()),
    import('../services/reputation-buckets').then(({ stopReputationBucketRefresher }) => stopReputationBucketRefresher()),
    import('../services/reputation-mirror').then(({ stopReputationMirror }) => stopReputationMirror()),
  ])
}
