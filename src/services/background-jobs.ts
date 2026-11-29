// ---------------------------------------------------------------------------
// Background jobs — process-lifetime workers and timers (U0 壳层).
//
// Extracted from index.ts so the entry point stays "assemble + start".
// P4-1：U1（G2+G4）的 14 个守护进程随路由迁入 entries/u1-jobs.ts 的 startJobs()；
// 这里只保留 U2 侧（G3/G5）的守护：a2a-worker / schedule-daemon / webhooks /
// reputation-buckets。启动顺序、fire-and-forget、日志前缀与异常口径保持不变。
// ---------------------------------------------------------------------------

/**
 * Start the U2 (G3/G5) background workers. Fire-and-forget: each job
 * self-schedules and reports its own failures via console.error; callers do
 * not await.
 */
export function startBackgroundJobs(): void {
  // Start A2A background worker for multi-agent task processing
  // （P0-1：仅 0 号实例 + A2A_WORKER_ENABLED 开关，判断在 startA2AWorker 内）
  import('./a2a-worker').then(({ startA2AWorker }) => {
    startA2AWorker()
  }).catch(err => {
    console.error('[Actora Gateway] Failed to start A2A Worker:', err.message)
  })

  // Start schedule daemon (R10): poll due user schedules → create chat tasks
  import('./schedule-daemon').then(({ startScheduleDaemon }) => {
    startScheduleDaemon()
  }).catch(err => {
    console.error('[Actora Gateway] Failed to start schedule daemon:', err.message)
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
}

/**
 * Stop the U2 background workers that expose an explicit stop() hook.
 *
 * Mirrors the original SIGTERM/SIGINT cleanup order. U1 侧守护进程由
 * entries/u1-jobs.ts 的 stopJobs() 负责；此处不再包含 endpoint-probe /
 * x402-capacity / deposit / order reconcile / agent-indexer 等已迁移项。
 */
export function stopBackgroundJobs(): Promise<unknown> {
  return Promise.allSettled([
    import('./a2a-worker').then(({ stopA2AWorker }) => stopA2AWorker()),
    import('./schedule-daemon').then(({ stopScheduleDaemon }) => stopScheduleDaemon()),
    import('./webhooks').then(({ stopWebhookDispatcher }) => stopWebhookDispatcher()),
    import('./reputation-buckets').then(({ stopReputationBucketRefresher }) => stopReputationBucketRefresher()),
  ])
}
