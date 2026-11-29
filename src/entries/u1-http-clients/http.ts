// ---------------------------------------------------------------------------
// Actora U1 — 内部 HTTP 传输
// ---------------------------------------------------------------------------
// 只负责 JSON 编解码、内部凭证、请求串联与超时；失败一律抛 U1RemoteError，
// 由调用方按原本地函数的失败语义（fail-closed / 静默 / 透传）分别处理。
//
// 契约要点（docs/INTERNAL_API.md）：
//   · 鉴权 X-Internal-Token；每个请求带 X-Request-Id（UUIDv4）；
//   · 写端点按需带 Idempotency-Key，且重试复用同一个键；
//   · 响应体三种形状：G1 信封 `{ ok, data, error }`、G4 存量业务体
//     `{ ok, quote }` / `{ ok:false, code, message }`、裸 DTO。这里统一拆封。
// ---------------------------------------------------------------------------

import { randomUUID } from 'node:crypto'
import { INTERNAL_ENDPOINTS } from '../../shared/contracts/internal-endpoints'
import { REMOTE_TIMEOUTS, internalToken, upstreamBaseUrl } from './config'

/** G1 §3：仅写端点可重试；退避 100ms / 300ms（最多 2 次）。 */
const RETRY_DELAYS_MS = [100, 300]
const RETRYABLE_STATUS = new Set([502, 503, 504])
const DEFAULT_TIMEOUT_MS = 10_000

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export class U1RemoteError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    readonly detail?: string,
    readonly code?: string,
  ) {
    super(message)
    this.name = 'U1RemoteError'
  }
}

export interface CallOptions {
  /** HTTP 方法（注册表仅定义 GET / POST）。 */
  method?: 'GET' | 'POST'
  /** JSON 请求体（GET 忽略）。 */
  body?: unknown
  /** 覆盖注册表的逐端点超时预算（一般不需要）。 */
  timeoutMs?: number
  /** 写端点的幂等键；缺省时由注册表 idempotency 决定是否自动生成。 */
  idempotencyKey?: string
  /** 目标基址；缺省走 upstreamBaseUrl()。P6 拆分后 g2/g4 进程用它指向 peer。 */
  baseUrl?: string
  /** 调用方标识（X-U1-Client 头）；缺省 'actora-u1'。 */
  clientName?: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function internalHeaders(
  sendJson: boolean,
  idempotencyKey?: string,
  clientName = 'actora-u1',
): Record<string, string> {
  const token = internalToken()
  return {
    ...(sendJson ? { 'Content-Type': 'application/json' } : {}),
    'X-U1-Client': clientName,
    'X-Request-Id': randomUUID(),
    ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}),
    ...(token ? { 'X-Internal-Token': token } : {}),
  }
}

/** 逐端点超时预算来自 G1 注册表（读语义 3–10s、结算 30s、Keel 授权 90s）。 */
function timeoutFor(path: string, override?: number): number {
  if (override !== undefined) return override
  if (REMOTE_TIMEOUTS.overrideMs !== null) return REMOTE_TIMEOUTS.overrideMs
  const spec = INTERNAL_ENDPOINTS.find((e) => e.path === path)
  return spec?.timeoutMs ?? DEFAULT_TIMEOUT_MS
}

/**
 * 拆响应体（三种形状，见文件头）：
 *   · G1 信封 `{ ok, data, error }`：ok=false 抛 U1RemoteError；ok=true 返回 data；
 *   · G4 存量业务体 `{ ok, quote }` / `{ ok:false, code, message }`：原样返回，
 *     由调用方判定（业务失败 ≠ 协议失败，不能吞成 undefined）；
 *   · 裸 DTO / null / 数组：原样返回。
 */
export function unwrapInternalBody<T>(body: unknown): T {
  if (!isRecord(body) || typeof body.ok !== 'boolean') return body as T
  // 只有同时带 data / error 的才是 G1 信封；否则是 G4 业务体。
  if (!('data' in body) && !('error' in body)) return body as T
  if (body.ok === false) {
    const error = isRecord(body.error) ? body.error : null
    throw new U1RemoteError(
      typeof error?.message === 'string' ? error.message : 'internal call rejected',
      200,
      undefined,
      typeof error?.code === 'string' ? error.code : undefined,
    )
  }
  return body.data as T
}

/** 调用主站内部端点（按注册表路径）；非 2xx / 超时 / 信封 ok=false 抛 U1RemoteError。 */
export async function callInternal<T>(path: string, opts: CallOptions = {}): Promise<T> {
  const method = opts.method ?? 'GET'
  const url = `${opts.baseUrl ?? upstreamBaseUrl()}${path}`
  const spec = INTERNAL_ENDPOINTS.find((e) => e.path === path)
  const sendBody = method !== 'GET' && opts.body !== undefined
  // 幂等键在重试循环外生成：同一次调用的所有重试复用同一个键。
  const idempotencyKey =
    opts.idempotencyKey ?? (spec?.idempotency === 'required' ? randomUUID() : undefined)
  // G1 §3：仅写端点可重试（重试复用幂等键，不会重复产生副作用）。
  const maxRetries = spec?.idempotency === 'required' ? RETRY_DELAYS_MS.length : 0

  for (let attempt = 0; ; attempt += 1) {
    let res: Response
    try {
      res = await fetch(url, {
        method,
        headers: internalHeaders(sendBody, idempotencyKey, opts.clientName),
        ...(sendBody ? { body: JSON.stringify(opts.body) } : {}),
        signal: AbortSignal.timeout(timeoutFor(path, opts.timeoutMs)),
      })
    } catch (err) {
      if (attempt < maxRetries) {
        await sleep(RETRY_DELAYS_MS[attempt])
        continue
      }
      throw new U1RemoteError(`U1 remote ${path} transport failed: ${(err as Error).message}`)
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
      if (RETRYABLE_STATUS.has(res.status) && attempt < maxRetries) {
        await sleep(RETRY_DELAYS_MS[attempt])
        continue
      }
      throw new U1RemoteError(`U1 remote ${path} failed: HTTP ${res.status}`, res.status, detail, code)
    }
    if (res.status === 204) return undefined as T
    return unwrapInternalBody<T>(await res.json())
  }
}
