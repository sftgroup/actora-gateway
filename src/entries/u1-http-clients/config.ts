// ---------------------------------------------------------------------------
// Actora U1 — remote-call switch
// ---------------------------------------------------------------------------
// 与 U3_REMOTE_CALLS 同构：U1_REMOTE_CALLS=0（默认）保持 U1 路由进程内的
// 本地 import 行为，可随时回滚；=1 时跨单元服务调用改走主站内部 HTTP 端点
// （契约见 contracts.ts / shared/contracts/internal-endpoints.ts）。
//
// P4-1 阶段 U1（G2+G4）自身暂无跨单元远端调用（0 条），本适配层先随组合根
// 就位，待 U1 内出现跨单元依赖时按注册表补充端点即可。
// ---------------------------------------------------------------------------

import { config } from '../../config'

/** 是否启用跨进程 HTTP 调用。逐模块适配层在调用点读取，便于单模块回退。 */
export function remoteCallsEnabled(): boolean {
  return process.env.U1_REMOTE_CALLS === '1'
}

/** 主站内部 API 基址（U1 进程内不要指向自身 3091）。 */
export function upstreamBaseUrl(): string {
  const raw =
    process.env.GATEWAY_INTERNAL_URL ||
    process.env.U1_UPSTREAM_URL ||
    `http://127.0.0.1:${config.port}`
  return raw.replace(/\/+$/, '')
}

/** 内部调用凭证：与既有 internal-* 路由共用 /internal/v1 信任边界。 */
export function internalToken(): string {
  return (
    process.env.U1_INTERNAL_TOKEN ||
    config.internalApiToken ||
    config.orchestrateToken ||
    ''
  )
}

/**
 * 超时预算：逐端点预算以 G1 注册表为准（3s / 5s / 10s / 30s / 90s）。
 * `U1_REMOTE_TIMEOUT_MS` 为运维用的全局覆盖项，未设置时走注册表。
 */
export const REMOTE_TIMEOUTS = {
  overrideMs: process.env.U1_REMOTE_TIMEOUT_MS
    ? Number(process.env.U1_REMOTE_TIMEOUT_MS)
    : null,
}
