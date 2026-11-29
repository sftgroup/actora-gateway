// ---------------------------------------------------------------------------
// Actora G3 — 进程入口（AI 运行时与协作）
// ---------------------------------------------------------------------------
// 组合根见 ./g3-app.ts（createG3App），守护见 ./g3-jobs.ts（startJobs/stopJobs）。
// 本文件只做进程级检查、监听与优雅退出，供 actora-g3 (:3092) 独立构建 / 部署 /
// 重启 / 回滚；主站（U0 壳）在 U2_SPLIT 开启时按前缀代理到本进程。
// ---------------------------------------------------------------------------

import { config } from '../config'
import { closePool } from '../lib/db'
import { createG3App } from './g3-app'
import { startJobs, stopJobs } from './g3-jobs'
import { internalToken } from './u1-http-clients'

// 1) 远程调用模式下没有内部令牌会静默 401（各 Owner 组 internalGuard 必拒），
//    启动即失败以便更早暴露。
if (!internalToken()) {
  console.error(
    '[Actora G3] 内部令牌为空（U1_INTERNAL_TOKEN / INTERNAL_API_TOKEN / ORCHESTRATE_TOKEN），' +
      'G3→G2/G4/G5 远程调用必然 401，拒绝启动',
  )
  process.exit(1)
}

// 2) 自指保护：GATEWAY_INTERNAL_URL 若指向本进程端口，跨域 HTTP 会打到 G3 自身
//    （3092 不提供主站 tenant/admin 等），属于隐性全故障，启动即失败。
if (process.env.GATEWAY_INTERNAL_URL) {
  const selfPort = String(config.port)
  let upstreamPort = ''
  try {
    const parsed = new URL(process.env.GATEWAY_INTERNAL_URL)
    upstreamPort = parsed.port || (parsed.protocol === 'https:' ? '443' : '80')
  } catch {
    console.error(
      `[Actora G3] GATEWAY_INTERNAL_URL 不是合法 URL：${process.env.GATEWAY_INTERNAL_URL}，拒绝启动`,
    )
    process.exit(1)
  }
  if (upstreamPort === selfPort) {
    console.error(
      `[Actora G3] GATEWAY_INTERNAL_URL 指向自身端口 ${selfPort}` +
        '（应指向主站，如 http://127.0.0.1:3090），拒绝启动',
    )
    process.exit(1)
  }
}

const app = createG3App()

// ── Graceful shutdown ──────────────────────────────────────────────────────
function shutdown(signal: string): void {
  console.log(`[Actora G3] ${signal} received — shutting down`)
  Promise.resolve(stopJobs())
    .catch(() => {})
    .finally(() => Promise.resolve(closePool()).finally(() => process.exit(0)))
}
process.on('SIGTERM', () => shutdown('SIGTERM'))
process.on('SIGINT', () => shutdown('SIGINT'))

app.listen(config.port, config.host, () => {
  console.log(`[Actora G3] Running on ${config.host}:${config.port}`)
  console.log(`[Actora G3] Mode: ${config.nodeEnv}`)
  console.log(
    `[Actora G3] Cross-domain calls: G2 → ${config.g2ProxyUrl}, ` +
      `G4 → ${config.g4ProxyUrl}, G5 → ${config.g5ProxyUrl}`,
  )
  startJobs()
})
