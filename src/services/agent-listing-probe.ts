// ---------------------------------------------------------------------------
// Actora Gateway — Listing Liveness Probe (P2.3)
// ---------------------------------------------------------------------------
// 上架前探活（口径 #9）：
//   A2A  GET  endpoint，3s 超时，200 且 JSON 含 name / url / skills；
//   MCP  POST initialize，5s 超时，200 且 body 含 result；
//   失败重试 2 次（共 3 次），间隔 2s；失败后 24h 才可重试（由路由层控制）。
//
// SSRF 防护：endpoint 必须 https（仅 http://localhost 供本地测试），拒绝私网 /
// 回环 / link-local 地址。
// ---------------------------------------------------------------------------

export type ProbeProtocol = 'a2a' | 'mcp'

export interface ProbeResult {
  ok: boolean
  protocol: ProbeProtocol
  latencyMs: number
  attempts: number
  error?: string
  details?: unknown
}

export interface ProbeOptions {
  /** 失败后的额外重试次数，默认 2（共 3 次尝试）。 */
  retries?: number
  /** 重试间隔（ms），默认 2000；测试可传 0 跳过等待。 */
  retryDelayMs?: number
}

const DEFAULT_TIMEOUT_A2A_MS = 3000
const DEFAULT_TIMEOUT_MCP_MS = 5000

/** 私网 / 回环 / link-local 字面量 IP（主机名解析后的 IP 无法在此校验，见注释）。 */
const PRIVATE_HOST_PATTERNS: RegExp[] = [
  /^127\./,
  /^10\./,
  /^192\.168\./,
  /^172\.(1[6-9]|2\d|3[01])\./,
  /^169\.254\./,
  /^0\.0\.0\.0$/,
  /^\[?::1\]?$/,
  /^\[?::$/,
]

/**
 * 校验 endpoint 是否允许探活。返回错误信息，合法则返回 null。
 * - 只允许 https://；http:// 仅允许 hostname === 'localhost'（本地测试）；
 * - 拒绝 IP 字面量形式的私网 / 回环 / link-local 地址。
 */
export function checkEndpointSafety(endpoint: unknown): string | null {
  const raw = typeof endpoint === 'string' ? endpoint.trim() : ''
  if (!raw) return 'endpoint 不能为空'
  if (raw.length > 2048) return 'endpoint 过长'

  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return 'endpoint 不是合法 URL'
  }

  const host = url.hostname.toLowerCase()
  const isLocalhost = host === 'localhost'
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLocalhost)) {
    return 'endpoint 必须使用 https://（http://localhost 仅供本地测试）'
  }
  if (PRIVATE_HOST_PATTERNS.some((re) => re.test(host))) {
    return 'endpoint 不允许指向私网 / 回环地址'
  }
  return null
}

function sleep(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve()
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function errorMessage(err: unknown): string {
  if (err instanceof Error) {
    if (err.name === 'TimeoutError' || err.name === 'AbortError') return 'TIMEOUT'
    return err.message || err.name
  }
  return String(err)
}

async function attemptA2A(endpoint: string): Promise<{ ok: boolean; error?: string; details?: unknown }> {
  const res = await fetch(endpoint, {
    method: 'GET',
    headers: { accept: 'application/json' },
    signal: AbortSignal.timeout(DEFAULT_TIMEOUT_A2A_MS),
  })

  if (!res.ok) {
    return { ok: false, error: `HTTP ${res.status}`, details: { status: res.status } }
  }

  let body: any
  try {
    body = await res.json()
  } catch {
    return { ok: false, error: 'INVALID_JSON' }
  }

  if (!body || typeof body !== 'object') {
    return { ok: false, error: 'INVALID_A2A_CARD', details: body ?? null }
  }
  if (typeof body.name !== 'string' || body.name.trim() === '') {
    return { ok: false, error: 'MISSING_NAME', details: body }
  }
  if (typeof body.url !== 'string' || body.url.trim() === '') {
    return { ok: false, error: 'MISSING_URL', details: body }
  }
  if (body.skills === undefined || body.skills === null || typeof body.skills !== 'object') {
    return { ok: false, error: 'MISSING_SKILLS', details: body }
  }
  return { ok: true, details: { name: body.name, url: body.url } }
}

/**
 * 从一段文本里取 JSON-RPC 响应：优先整体 JSON.parse，失败再按 SSE 事件解析
 * （SSE 允许把一条 JSON 拆到多行 `data:`，按空行分事件后拼接）。
 */
function parseJsonRpcBody(text: string): any | undefined {
  const trimmed = text.trim()
  if (trimmed === '') return undefined
  try {
    return JSON.parse(trimmed)
  } catch {
    /* 不是整体 JSON，继续按 SSE 解析 */
  }
  for (const event of trimmed.split(/\r?\n\r?\n/)) {
    const payload = event
      .split(/\r?\n/)
      .filter((l) => l.startsWith('data:'))
      .map((l) => l.slice(5).trimStart())
      .join('\n')
    if (payload === '') continue
    try {
      return JSON.parse(payload)
    } catch {
      /* 忽略非 JSON 的 data 行 */
    }
  }
  return undefined
}

/**
 * 读取第一条 JSON-RPC 响应。MCP Streamable HTTP 的官方传输是 SSE，
 * 且服务器可能在返回 initialize 结果后保持连接不断开 —— 所以必须边读边解析，
 * 拿到第一条消息就取消读取，不能等整个响应体结束。
 */
export async function readFirstJsonRpc(res: Response): Promise<any | undefined> {
  const contentType = res.headers.get('content-type') ?? ''
  if (!res.body || !contentType.includes('text/event-stream')) {
    return parseJsonRpcBody(await res.text())
  }
  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      const events = buffer.split(/\r?\n\r?\n/)
      buffer = events.pop() ?? ''
      for (const event of events) {
        const parsed = parseJsonRpcBody(event)
        if (parsed && typeof parsed === 'object') return parsed
      }
    }
    return parseJsonRpcBody(buffer)
  } finally {
    void reader.cancel().catch(() => {})
  }
}

async function attemptMCP(endpoint: string): Promise<{ ok: boolean; error?: string; details?: unknown }> {
  const res = await fetch(endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'actora-probe', version: '1' },
      },
    }),
    signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MCP_MS),
  })

  if (res.status !== 200) {
    return { ok: false, error: `HTTP ${res.status}`, details: { status: res.status } }
  }

  let body: any
  try {
    body = await readFirstJsonRpc(res)
  } catch (err) {
    return { ok: false, error: errorMessage(err) }
  }

  if (!body) {
    return { ok: false, error: 'INVALID_JSON' }
  }

  if (typeof body !== 'object' || body.result === undefined || body.result === null) {
    return { ok: false, error: 'MISSING_RESULT', details: body ?? null }
  }
  return { ok: true, details: { result: body.result } }
}

/**
 * 探活一个上架 endpoint。失败自动重试（默认 2 次、间隔 2s）。
 * 非法 endpoint（SSRF / 协议）不重试，直接返回 ok=false。
 */
export async function probeListing(
  endpoint: string,
  protocol: ProbeProtocol,
  opts: ProbeOptions = {},
): Promise<ProbeResult> {
  const retries = Math.max(0, Math.trunc(opts.retries ?? 2))
  const retryDelayMs = Math.max(0, Math.trunc(opts.retryDelayMs ?? 2000))
  const started = Date.now()

  const unsafe = checkEndpointSafety(endpoint)
  if (unsafe) {
    return { ok: false, protocol, latencyMs: 0, attempts: 0, error: unsafe }
  }

  let last: { ok: boolean; error?: string; details?: unknown } = { ok: false, error: 'NOT_ATTEMPTED' }
  let attempts = 0

  for (let i = 0; i <= retries; i += 1) {
    if (i > 0) await sleep(retryDelayMs)
    attempts = i + 1
    try {
      last = protocol === 'mcp' ? await attemptMCP(endpoint) : await attemptA2A(endpoint)
    } catch (err) {
      last = { ok: false, error: errorMessage(err) }
    }
    if (last.ok) break
  }

  return {
    ok: last.ok,
    protocol,
    latencyMs: Date.now() - started,
    attempts,
    ...(last.error ? { error: last.error } : {}),
    ...(last.details !== undefined ? { details: last.details } : {}),
  }
}
