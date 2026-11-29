// ---------------------------------------------------------------------------
// Actora U2 — 进程入口（G3 AI 运行时与协作 + G5 回执/声誉）
// ---------------------------------------------------------------------------
// 组合根见 ./u2-app.ts（createU2App），守护见 ./u2-jobs.ts（startJobs/stopJobs）。
// 本文件只做进程级检查、监听与优雅退出，供 actora-u2 (:3092) 独立构建 / 部署 /
// 重启 / 回滚；主站（U0 壳）保留同名前缀的透明代理。
// ---------------------------------------------------------------------------

import { config } from '../config'
import { closePool } from '../lib/db'
import { createU2App } from './u2-app'
import { startJobs, stopJobs } from './u2-jobs'

// 自指保护：GATEWAY_INTERNAL_URL 若指向本进程端口，G3/G5 的跨域回环调用会打到
// U2 自身（3092 不提供主站 tenant/admin 等），属于隐性全故障，启动即失败。
if (process.env.GATEWAY_INTERNAL_URL) {
  const selfPort = String(config.port)
  let upstreamPort = ''
  try {
    const parsed = new URL(process.env.GATEWAY_INTERNAL_URL)
    upstreamPort = parsed.port || (parsed.protocol === 'https:' ? '443' : '80')
  } catch {
    console.error(
      `[Actora U2] GATEWAY_INTERNAL_URL 不是合法 URL：${process.env.GATEWAY_INTERNAL_URL}，拒绝启动`,
    )
    process.exit(1)
  }
  if (upstreamPort === selfPort) {
    console.error(
      `[Actora U2] GATEWAY_INTERNAL_URL 指向自身端口 ${selfPort}` +
        '（应指向主站，如 http://127.0.0.1:3090），拒绝启动',
    )
    process.exit(1)
  }
}

const app = createU2App()

// ── Graceful shutdown ──────────────────────────────────────────────────────
function shutdown(signal: string): void {
  console.log(`[Actora U2] ${signal} received — shutting down`)
  Promise.resolve(stopJobs())
    .catch(() => {})
    .finally(() => Promise.resolve(closePool()).finally(() => process.exit(0)))
}
process.on('SIGTERM', () => shutdown('SIGTERM'))
process.on('SIGINT', () => shutdown('SIGINT'))

app.listen(config.port, config.host, () => {
  console.log(`[Actora U2] Running on ${config.host}:${config.port}`)
  console.log(`[Actora U2] Mode: ${config.nodeEnv}`)
  // U2 单实例（pm2 fork ×1）；各守护自身的 A2A_WORKER_ENABLED /
  // NODE_APP_INSTANCE / *_INTERVAL_SEC<=0 守卫保持不变。
  startJobs()
})
