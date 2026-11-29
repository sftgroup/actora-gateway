// ---------------------------------------------------------------------------
// Actora Gateway — U0 → U1 内部租户契约客户端（G1）
// ---------------------------------------------------------------------------
// P4-1：tenant 侧 4 组 G4 读/写迁到 U1 后，U0 壳层（routes/tenant.ts）不再
// 直接 import G4 服务，改为经本客户端调用 actora-u1 (:3091) 的
// /internal/v1/tenant/* 内部端点，并把状态码与响应体原样透传给调用方。
//
// 与 u3-http-clients 的区别：这里只服务 U0 壳 → U1 的单向转发，无本地回退
// 开关（代码已物理迁移）；回滚靠部署层切回 actora-u1 的 current 并重启。
// 契约登记见 shared/contracts/internal-endpoints.ts（39 条注册表，含 3 条
// tenant 写端点）与 docs/INTERNAL_API.md §6。
// ---------------------------------------------------------------------------

import { randomUUID } from 'node:crypto'
import { config } from '../../config'
import { INTERNAL_ENDPOINTS } from '../../shared/contracts/internal-endpoints'

export interface U1TenantResult<T = unknown> {
  status: number
  body: T
}

export interface U1TenantCallOptions {
  tenantId: string
  /** GET 附加查询参数（已含 tenantId 之外的字段时使用）。 */
  query?: Record<string, string | undefined>
  /** POST/DELETE 请求体；tenantId 会自动合并进去。 */
  body?: Record<string, unknown>
  /** 首字节/总超时；缺省时按契约注册表对应端点的 timeoutMs。 */
  timeoutMs?: number
}

const TENANT_PREFIX = '/internal/v1/tenant'

/**
 * 读契约注册表里该（方法, 路径）端点的超时。P4-2 起 3 条 tenant 写端点已入册
 * （无幂等分类），方法参与匹配以区分同路径的 GET / POST / DELETE。
 * 未登记回落 10s。
 */
function registryTimeoutMs(method: 'GET' | 'POST' | 'DELETE', path: string): number {
  const full = `${TENANT_PREFIX}${path}`
  return INTERNAL_ENDPOINTS.find((e) => e.method === method && e.path === full)?.timeoutMs ?? 10_000
}

function resolveTimeoutMs(
  method: 'GET' | 'POST' | 'DELETE',
  path: string,
  override?: number,
): number {
  if (override !== undefined) return override
  return registryTimeoutMs(method, path)
}

function internalToken(): string {
  return config.internalApiToken || config.orchestrateToken || ''
}

/**
 * 调用 U1 的 /internal/v1/tenant/* 端点。
 * 非 2xx 不抛错——把 { status, body } 交还调用方原样透传；
 * 仅传输失败（网络 / 超时）抛错，由调用方回 500（与迁移前 DB 异常口径一致）。
 */
export async function callU1Tenant<T = unknown>(
  method: 'GET' | 'POST' | 'DELETE',
  path: string,
  opts: U1TenantCallOptions,
): Promise<U1TenantResult<T>> {
  // 必须带 TENANT_PREFIX：U1 只在 /internal/v1/tenant 前缀挂载该组端点，
  // 裸后缀会落到 U1 兜底 404 并被原样透传给租户端（P0，复核实测）。
  // P6-1c：U1_SPLIT=1 时 tenant 终点随 G4 拆分迁到 actora-g4 (:3094)；
  // 未拆分沿用 actora-u1 (:3091)，零行为变更。
  const baseUrl = config.u1Split ? config.g4ProxyUrl : config.u1ProxyUrl
  const url = new URL(`${baseUrl}${TENANT_PREFIX}${path}`)
  let payload: string | undefined
  if (method === 'GET') {
    url.searchParams.set('tenantId', opts.tenantId)
    for (const [key, value] of Object.entries(opts.query ?? {})) {
      if (value !== undefined) url.searchParams.set(key, value)
    }
  } else {
    payload = JSON.stringify({ ...(opts.body ?? {}), tenantId: opts.tenantId })
  }

  const headers: Record<string, string> = {
    'X-Request-Id': randomUUID(),
    'X-Internal-Client': 'actora-gateway',
  }
  const token = internalToken()
  if (token) headers['X-Internal-Token'] = token
  if (payload !== undefined) headers['Content-Type'] = 'application/json'

  const res = await fetch(url, {
    method,
    headers,
    ...(payload !== undefined ? { body: payload } : {}),
    signal: AbortSignal.timeout(resolveTimeoutMs(method, path, opts.timeoutMs)),
  })

  const text = await res.text()
  let body: unknown = null
  if (text) {
    try {
      body = JSON.parse(text)
    } catch {
      body = { error: text.slice(0, 2000) }
    }
  }
  return { status: res.status, body: body as T }
}
