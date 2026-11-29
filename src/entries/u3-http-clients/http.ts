// ---------------------------------------------------------------------------
// Actora U3 — 内部 HTTP 传输
// ---------------------------------------------------------------------------
// 只负责 JSON 编解码、内部凭证、请求串联与超时；失败一律抛 U3RemoteError，
// 由各模块适配层按原本地函数的失败语义（fail-closed / 静默 / 透传）分别处理。
//
// 契约要点（docs/INTERNAL_API.md）：
//   · 鉴权 X-Internal-Token；每个请求带 X-Request-Id（UUIDv4）；
//   · 写端点按需带 Idempotency-Key，且重试复用同一个键；
//   · 响应体有三种形状：G1 信封 `{ ok, data, error }`、G4 存量业务体
//     `{ ok, quote }` / `{ ok:false, code, message }`、裸 DTO。这里统一拆封。
// ---------------------------------------------------------------------------

import { randomUUID } from 'node:crypto'
import { getInternalEndpoint } from '../../shared/contracts/internal-endpoints'
import { REMOTE_TIMEOUTS, internalToken, upstreamBaseUrl } from './config'
import { U3_ENDPOINTS, type U3EndpointId } from './contracts'

/** G1 §3：仅写端点可重试；退避 100ms / 300ms（最多 2 次）。 */
const RETRY_DELAYS_MS = [100, 300]
const RETRYABLE_STATUS = new Set([502, 503, 504])

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export class U3RemoteError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    readonly detail?: string,
    readonly code?: string,
  ) {
    super(message)
    this.name = 'U3RemoteError'
  }
}

export interface PostOptions {
  /** 覆盖注册表的逐端点超时预算（一般不需要）。 */
  timeoutMs?: number
  /** 写端点的幂等键；缺省时由调用方决定是否必须。 */
  idempotencyKey?: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function internalHeaders(idempotencyKey?: string): Record<string, string> {
  const token = internalToken()
  return {
    'Content-Type': 'application/json',
    'X-U3-Client': 'actora-u3',
    'X-Request-Id': randomUUID(),
    ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}),
    ...(token ? { 'X-Internal-Token': token } : {}),
  }
}

/** 逐端点超时预算来自 G1 注册表（读语义 3–10s、结算 30s、Keel 授权 90s）。 */
function timeoutFor(id: U3EndpointId, override?: number): number {
  if (override !== undefined) return override
  if (REMOTE_TIMEOUTS.overrideMs !== null) return REMOTE_TIMEOUTS.overrideMs
  return getInternalEndpoint(id).timeoutMs
}

/**
 * 拆响应体（三种形状，见文件头）：
 *   · G1 信封 `{ ok, data, error }`：ok=false 抛 U3RemoteError；ok=true 返回 data；
 *   · G4 存量业务体 `{ ok, quote }` / `{ ok:false, code, message }`：原样返回，
 *     由适配层判定（业务失败 ≠ 协议失败，不能吞成 undefined）；
 *   · 裸 DTO / null / 数组：原样返回。
 */
export function unwrapInternalBody<T>(body: unknown): T {
  if (!isRecord(body) || typeof body.ok !== 'boolean') return body as T
  // 只有同时带 data / error 的才是 G1 信封；否则是 G4 业务体。
  if (!('data' in body) && !('error' in body)) return body as T
  if (body.ok === false) {
    const error = isRecord(body.error) ? body.error : null
    throw new U3RemoteError(
      typeof error?.message === 'string' ? error.message : 'internal call rejected',
      200,
      undefined,
      typeof error?.code === 'string' ? error.code : undefined,
    )
  }
  return body.data as T
}

/** POST JSON 到主站内部端点；非 2xx / 超时 / 信封 ok=false 抛 U3RemoteError。 */
export async function postJson<T>(
  id: U3EndpointId,
  body: unknown,
  opts: PostOptions = {},
): Promise<T> {
  const spec = getInternalEndpoint(id)
  const path = U3_ENDPOINTS[id]
  const url = `${upstreamBaseUrl()}${path}`
  // 幂等键在重试循环外生成：同一次调用的所有重试复用同一个键。
  // 写端点（idempotency='required'）必须带键；调用方给出事件 id 时优先复用。
  const idempotencyKey =
    opts.idempotencyKey ?? (spec.idempotency === 'required' ? randomUUID() : undefined)
  // G1 §3：仅写端点可重试（重试会复用幂等键，不会重复产生副作用）。
  const maxRetries = spec.idempotency === 'required' ? RETRY_DELAYS_MS.length : 0

  for (let attempt = 0; ; attempt += 1) {
    let res: Response
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: internalHeaders(idempotencyKey),
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutFor(id, opts.timeoutMs)),
      })
    } catch (err) {
      if (attempt < maxRetries) {
        await sleep(RETRY_DELAYS_MS[attempt])
        continue
      }
      throw new U3RemoteError(
        `U3 remote ${id} transport failed: ${(err as Error).message}`,
      )
    }

    if (!res.ok) {
      let detail = ''
      let code: string | undefined
      try {
        const text = await res.text()
        detail = text.slice(0, 2000)
        const parsed = JSON.parse(text) as { error?: { code?: string; message?: string } }
        code = parsed.error?.code
      } catch {
        /* 非 JSON 错误体：保留原始文本，忽略解析失败 */
      }
      // 502/503/504 多为重启 / 瞬时不可用；带幂等键重试不会重复计数。
      if (RETRYABLE_STATUS.has(res.status) && attempt < maxRetries) {
        await sleep(RETRY_DELAYS_MS[attempt])
        continue
      }
      throw new U3RemoteError(`U3 remote ${id} failed: HTTP ${res.status}`, res.status, detail, code)
    }
    if (res.status === 204) return undefined as T
    return unwrapInternalBody<T>(await res.json())
  }
}

/**
 * 直连上游的流式 POST（conversation-service）。
 * 不在此处判定 status：调用方沿用 `upstream.ok` 语义，保持与本地代理一致。
 * 只约束「连接 + 首包」超时（默认 10s）；响应头返回后不再计时，SSE 不设总时长。
 */
export async function postUpstreamStream(
  url: string,
  body: unknown,
  headers: Record<string, string>,
  connectTimeoutMs: number = 10_000,
): Promise<Response> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), connectTimeoutMs)
  try {
    return await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
        ...headers,
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    })
  } finally {
    clearTimeout(timer)
  }
}
