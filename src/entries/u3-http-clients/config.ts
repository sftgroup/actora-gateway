// ---------------------------------------------------------------------------
// Actora U3 — remote-call switch
// ---------------------------------------------------------------------------
// U3_REMOTE_CALLS=0（默认）保持本轮之前的本地 import 行为，可随时回滚；
// U3_REMOTE_CALLS=1 时跨域服务调用改走主站内部 HTTP 端点（契约见 contracts.ts）。
// ---------------------------------------------------------------------------

import { config } from '../../config'

/** 是否启用跨进程 HTTP 调用。逐模块适配层在调用点读取，便于单模块回退。 */
export function remoteCallsEnabled(): boolean {
  return process.env.U3_REMOTE_CALLS === '1'
}

/** 主站内部 API 基址（U3 进程内不要指向自身 3093）。 */
export function upstreamBaseUrl(): string {
  const raw =
    process.env.GATEWAY_INTERNAL_URL ||
    process.env.U3_UPSTREAM_URL ||
    `http://127.0.0.1:${config.port}`
  return raw.replace(/\/+$/, '')
}

/** 内部调用凭证：与既有 internal-* 路由共用 /internal/v1 信任边界。 */
export function internalToken(): string {
  return (
    process.env.U3_INTERNAL_TOKEN ||
    config.internalApiToken ||
    config.orchestrateToken ||
    ''
  )
}

/**
 * 超时预算：逐端点预算以 G1 注册表为准（3s / 10s / 30s / 90s）。
 * `U3_REMOTE_TIMEOUT_MS` 为运维用的全局覆盖项，未设置时走注册表。
 * 对话流（SSE）不设总时长，只设 10s 连接超时（见 http.ts）。
 */
export const REMOTE_TIMEOUTS = {
  overrideMs: process.env.U3_REMOTE_TIMEOUT_MS
    ? Number(process.env.U3_REMOTE_TIMEOUT_MS)
    : null,
}
