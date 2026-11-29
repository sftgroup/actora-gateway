// ---------------------------------------------------------------------------
// Actora G5 — 后台守护进程（回执与声誉）
// ---------------------------------------------------------------------------
// P6-2b：自 u2-jobs.ts 拆出 G5 守护（webhook 投递 / 声誉三态 / 索引 / 镜像）。
// 启动顺序、fire-and-forget、开关与异常口径照搬原实现；
// 动态 import 发生在装配层（entries/），不计跨域边。
//
// 4 个守护：
//   · services/webhooks.startWebhookDispatcher / stopWebhookDispatcher
//   · services/reputation-buckets.startReputationBucketRefresher / stop…
//   · services/reputation-indexer.startReputationIndexer（返回 Timeout，无 stop 导出）
//   · services/reputation-mirror.startReputationMirror / stopReputationMirror
// ---------------------------------------------------------------------------

// 声誉索引器无 stop 导出，启动时捕获其 Timeout，由 stopJobs() clearInterval 关闭。
// 声明置于 startJobs() 之前，避免使用点先于声明（TDZ 隐患）。
let indexerTimer: NodeJS.Timeout | null = null

/** 启动 G5 全部后台工作。Fire-and-forget：各任务自调度、自行 console.error。 */
export function startJobs(): void {
  // webhook 投递失败后的退避重试（065）
  import('../services/webhooks').then(({ startWebhookDispatcher }) => {
    startWebhookDispatcher()
  }).catch(err => {
    console.error('[Actora G5] Failed to start webhook dispatcher:', err.message)
  })

  // 回执 / 结算 / 评价 → 声誉三态，5 分钟一轮（066）
  import('../services/reputation-buckets').then(({ startReputationBucketRefresher }) => {
    startReputationBucketRefresher()
  }).catch(err => {
    console.error('[Actora G5] Failed to start reputation bucket refresher:', err.message)
  })

  // 声誉索引（定时索引 + 白名单快照）。该函数返回 Timeout，无 stop 导出，
  // 故在此捕获，交由 stopJobs() clearInterval 关闭。
  import('../services/reputation-indexer').then(({ startReputationIndexer }) => {
    indexerTimer = startReputationIndexer()
  }).catch(err => {
    console.error('[Actora G5] Failed to start reputation indexer:', err.message)
  })

  // 声誉镜像补偿（链上 → DB）。退役时经 stopReputationMirror() 关闭。
  import('../services/reputation-mirror').then(({ startReputationMirror }) => {
    startReputationMirror()
  }).catch(err => {
    console.error('[Actora G5] Failed to start reputation mirror:', err.message)
  })
}

/**
 * 停止 G5 守护进程。由 entries/g5.ts 的 shutdown 调用（G5 单实例）。
 * reputation-indexer 无 stop 导出，这里清掉 start 时捕获的定时器；
 * reputation-mirror 必须经 stopReputationMirror() 关闭。
 */
export function stopJobs(): Promise<unknown> {
  if (indexerTimer) {
    clearInterval(indexerTimer)
    indexerTimer = null
  }
  return Promise.allSettled([
    import('../services/webhooks').then(({ stopWebhookDispatcher }) => stopWebhookDispatcher()),
    import('../services/reputation-buckets').then(({ stopReputationBucketRefresher }) => stopReputationBucketRefresher()),
    import('../services/reputation-mirror').then(({ stopReputationMirror }) => stopReputationMirror()),
  ])
}
