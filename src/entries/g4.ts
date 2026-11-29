// ---------------------------------------------------------------------------
// Actora G4 — 进程入口（支付与商业化）
// ---------------------------------------------------------------------------
// 组合根见 ./g4-app.ts（createG4App），守护见 ./g4-jobs.ts（startJobs/stopJobs）。
// 本文件只做进程级检查、监听与优雅退出，供 actora-g4 (:3094) 独立构建 / 部署 /
// 重启 / 回滚；主站（U0 壳）在 U1_SPLIT 开启时把 G4 前缀代理到本进程。
// ---------------------------------------------------------------------------

import { config } from '../config'
import { closePool } from '../lib/db'
import { idemStoreStatus } from '../routes/internal-payments'
import { createG4App } from './g4-app'
import { startJobs, stopJobs } from './g4-jobs'
import { internalToken } from './u1-http-clients'

// 1) 远程调用模式下没有内部令牌会静默 401（G2 提供端 internalGuard 必拒），
//    启动即失败以便更早暴露。
if (!internalToken()) {
  console.error(
    '[Actora G4] 内部令牌为空（U1_INTERNAL_TOKEN / INTERNAL_API_TOKEN / ORCHESTRATE_TOKEN），' +
      'G4→G2 远程调用必然 401，拒绝启动',
  )
  process.exit(1)
}

// 2) 自指保护：GATEWAY_INTERNAL_URL 若指向本进程端口，跨域 HTTP 会打到 G4 自身
//    （3094 不提供主站 tenant/admin 等），属于隐性全故障，启动即失败。
if (process.env.GATEWAY_INTERNAL_URL) {
  const selfPort = String(config.port)
  let upstreamPort = ''
  try {
    const parsed = new URL(process.env.GATEWAY_INTERNAL_URL)
    upstreamPort = parsed.port || (parsed.protocol === 'https:' ? '443' : '80')
  } catch {
    console.error(
      `[Actora G4] GATEWAY_INTERNAL_URL 不是合法 URL：${process.env.GATEWAY_INTERNAL_URL}，拒绝启动`,
    )
    process.exit(1)
  }
  if (upstreamPort === selfPort) {
    console.error(
      `[Actora G4] GATEWAY_INTERNAL_URL 指向自身端口 ${selfPort}` +
        '（应指向主站，如 http://127.0.0.1:3090），拒绝启动',
    )
    process.exit(1)
  }
}

// 3) 支付幂等：写端点归属 G4，生产禁止进程内存兜底（多 worker 内存互不可见，
//    同键重试会二次结算/扣款）。
if (config.nodeEnv === 'production' && config.internalIdemAllowMemory) {
  console.error(
    '[Actora G4] FATAL: INTERNAL_IDEM_ALLOW_MEMORY=1 is not allowed in production ' +
      '(payment idempotency would be per-worker). Configure a shared REDIS_URL instead.',
  )
  process.exit(1)
}

const app = createG4App()

// ── Graceful shutdown ──────────────────────────────────────────────────────
function shutdown(signal: string): void {
  console.log(`[Actora G4] ${signal} received — shutting down`)
  Promise.resolve(stopJobs())
    .catch(() => {})
    .finally(() => Promise.resolve(closePool()).finally(() => process.exit(0)))
}
process.on('SIGTERM', () => shutdown('SIGTERM'))
process.on('SIGINT', () => shutdown('SIGINT'))

app.listen(config.port, config.host, () => {
  console.log(`[Actora G4] Running on ${config.host}:${config.port}`)
  console.log(`[Actora G4] Mode: ${config.nodeEnv}`)
  console.log(`[Actora G4] Cross-domain calls: remote → ${config.g2ProxyUrl} (G2 ports)`)

  // 支付幂等：非 redis 形态必须显式可见（memory 仅单实例可用，unavailable 会让
  // /internal/v1/x402/settle 等写端点直接 503）。
  const idem = idemStoreStatus()
  if (idem.kind !== 'redis') {
    console.warn(
      `[Actora G4] idempotency store is '${idem.kind}' — payment write endpoints ` +
        (idem.kind === 'unavailable' ? 'will return 503.' : 'only dedupe within this process.'),
    )
  }

  startJobs()
})
