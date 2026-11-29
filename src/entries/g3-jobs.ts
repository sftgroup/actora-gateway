// ---------------------------------------------------------------------------
// Actora G3 — 后台守护进程（AI 运行时与协作）
// ---------------------------------------------------------------------------
// P6-2b：自 u2-jobs.ts 拆出 G3 守护（A2A 任务处理 / 定时任务守护）。
// 启动顺序、fire-and-forget、开关与异常口径照搬原实现；
// 动态 import 发生在装配层（entries/），不计跨域边。
//
// 2 个守护：
//   · services/a2a-worker.startA2AWorker（+ stopA2AWorker）
//   · services/schedule-daemon.startScheduleDaemon（+ stopScheduleDaemon）
// 实例守卫（NODE_APP_INSTANCE）、A2A_WORKER_ENABLED 与各 *_INTERVAL_SEC<=0 的
// 关闭开关原样保留：它们位于各 start* 函数内部，这里按原样调用。
// ---------------------------------------------------------------------------

/** 启动 G3 全部后台工作。Fire-and-forget：各任务自调度、自行 console.error。 */
export function startJobs(): void {
  // A2A 多 Agent 任务处理（仅 0 号实例 + A2A_WORKER_ENABLED，判断在 startA2AWorker 内）
  import('../services/a2a-worker').then(({ startA2AWorker }) => {
    startA2AWorker()
  }).catch(err => {
    console.error('[Actora G3] Failed to start A2A Worker:', err.message)
  })

  // 定时任务守护（R10）：轮询到期 schedule → 创建 chat task
  import('../services/schedule-daemon').then(({ startScheduleDaemon }) => {
    startScheduleDaemon()
  }).catch(err => {
    console.error('[Actora G3] Failed to start schedule daemon:', err.message)
  })
}

/** 停止 G3 守护进程。由 entries/g3.ts 的 shutdown 调用（G3 单实例）。 */
export function stopJobs(): Promise<unknown> {
  return Promise.allSettled([
    import('../services/a2a-worker').then(({ stopA2AWorker }) => stopA2AWorker()),
    import('../services/schedule-daemon').then(({ stopScheduleDaemon }) => stopScheduleDaemon()),
  ])
}
