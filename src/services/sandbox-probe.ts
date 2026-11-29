// ---------------------------------------------------------------------------
// Actora Gateway — Sandbox Endpoint Probe (M1)
// ---------------------------------------------------------------------------
// 沙盒 Agent 的端点探测：比上架探活更严格，用于「未上链」阶段给开发者反馈。
//   · 出网限制：仅 https、禁私网 / 回环 / link-local（含 DNS 解析结果）、禁重定向
//   · 超时 10s、响应体上限 256 KB
//   · 失败分类：blocked / dns_failed / connect_failed / http_error / not_mcp / no_tools
//   · MCP：initialize → tools/list，统计工具数与 readOnlyHint 数量
//
// 已知限制：DNS 解析与 fetch 各自解析一次，理论上存在 DNS rebinding 窗口；
// 若要彻底封堵需用自定义 dispatcher 固定解析后的 IP，留待后续加固。
// ---------------------------------------------------------------------------

import { lookup } from 'node:dns/promises'
import { readFirstJsonRpc } from './agent-listing-probe'

export type SandboxProbeCode =
  | 'blocked'
  | 'dns_failed'
  | 'connect_failed'
  | 'http_error'
  | 'not_mcp'
  | 'no_tools'

export interface SandboxEndpointCheck {
  ok: boolean
  code?: 'blocked' | 'dns_failed'
  detail?: string
}

export interface SandboxProbeResult {
  ok: boolean
  endpoint: string
  latencyMs: number
  errorCode?: SandboxProbeCode
  errorDetail?: string
  toolCount?: number
  readOnlyToolCount?: number
  serverName?: string
}

const MAX_ENDPOINT_LEN = 2048
const PROBE_TIMEOUT_MS = 10_000
const DNS_TIMEOUT_MS = 3_000
const MAX_RESPONSE_BYTES = 256 * 1024
const PROBE_UA = 'Actora-Sandbox-Probe/1'

/** 保留 / 私网 / 回环 / link-local / CGNAT 段。 */
function isPrivateIpv4(ip: string): boolean {
  const parts = ip.split('.').map(Number)
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false
  const [a, b] = parts
  if (a === 0 || a === 10 || a === 127) return true
  if (a === 169 && b === 254) return true
  if (a === 172 && b >= 16 && b <= 31) return true
  if (a === 192 && b === 168) return true
  if (a === 100 && b >= 64 && b <= 127) return true
  if (a === 198 && (b === 18 || b === 19)) return true
  if (a >= 224) return true
  return false
}

function isPrivateIp(ip: string): boolean {
  const value = ip.trim().toLowerCase()
  if (value.includes(':')) {
    const bare = value.replace(/^\[|\]$/g, '')
    if (bare === '::1' || bare === '::') return true
    if (/^f[cd][0-9a-f]{2}:/.test(bare)) return true // fc00::/7 unique local
    if (/^fe[89ab][0-9a-f]:/.test(bare)) return true // fe80::/10 link-local
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(bare)
    if (mapped) return isPrivateIpv4(mapped[1])
    return false
  }
  return isPrivateIpv4(value)
}

const BLOCKED_SUFFIXES = ['.localhost', '.local', '.internal', '.lan', '.home.arpa']

function blocked(detail: string): SandboxEndpointCheck {
  return { ok: false, code: 'blocked', detail }
}

/**
 * 校验沙盒 endpoint 是否允许平台主动访问。
 * 通过 URL 字面量 + DNS 解析结果双重校验。
 */
export async function checkSandboxEndpoint(endpointInput: unknown): Promise<SandboxEndpointCheck> {
  const raw = typeof endpointInput === 'string' ? endpointInput.trim() : ''
  if (!raw) return blocked('endpoint is required')
  if (raw.length > MAX_ENDPOINT_LEN) return blocked('endpoint is too long')

  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return blocked('endpoint is not a valid URL')
  }

  if (url.protocol !== 'https:') return blocked('endpoint must use https://')
  if (url.username || url.password) return blocked('endpoint must not contain credentials')

  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '')
  if (!host) return blocked('endpoint host is missing')
  if (host === 'localhost' || BLOCKED_SUFFIXES.some((s) => host.endsWith(s))) {
    return blocked('endpoint must not point to a local or internal host')
  }
  if (isPrivateIp(host)) return blocked('endpoint must not point to a private address')

  // 字面量 IP 无需解析
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host) || host.includes(':')) return { ok: true }

  let addresses: { address: string }[]
  try {
    addresses = await Promise.race([
      lookup(host, { all: true }),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('DNS_TIMEOUT')), DNS_TIMEOUT_MS)),
    ])
  } catch (err) {
    return {
      ok: false,
      code: 'dns_failed',
      detail: err instanceof Error ? err.message : String(err),
    }
  }
  if (addresses.length === 0) return { ok: false, code: 'dns_failed', detail: 'no DNS records' }
  const privateHit = addresses.find((a) => isPrivateIp(a.address))
  if (privateHit) return blocked(`endpoint resolves to a private address (${privateHit.address})`)

  return { ok: true }
}

function fetchFailure(err: unknown): { errorCode: SandboxProbeCode; errorDetail: string } {
  if (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
    return { errorCode: 'connect_failed', errorDetail: 'timeout' }
  }
  const cause = (err as any)?.cause
  const reason = String(cause?.code ?? cause?.message ?? (err instanceof Error ? err.message : err))
  if (reason.includes('ENOTFOUND') || reason.includes('EAI_AGAIN')) {
    return { errorCode: 'dns_failed', errorDetail: reason }
  }
  return { errorCode: 'connect_failed', errorDetail: reason }
}

function readFailure(err: unknown): { errorCode: SandboxProbeCode; errorDetail: string } {
  const message = err instanceof Error ? err.message : String(err)
  if (message === 'RESPONSE_TOO_LARGE') {
    return { errorCode: 'not_mcp', errorDetail: `response exceeds ${MAX_RESPONSE_BYTES} bytes` }
  }
  if (err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')) {
    return { errorCode: 'connect_failed', errorDetail: 'timeout' }
  }
  return { errorCode: 'not_mcp', errorDetail: `unreadable response: ${message}` }
}

async function postJsonRpc(endpoint: string, body: unknown, timeoutMs = PROBE_TIMEOUT_MS): Promise<Response> {
  return fetch(endpoint, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'user-agent': PROBE_UA,
    },
    body: JSON.stringify(body),
    redirect: 'manual',
    signal: AbortSignal.timeout(timeoutMs),
  })
}

function httpFailure(status: number): { errorCode: SandboxProbeCode; errorDetail: string } {
  if (status >= 300 && status < 400) {
    return { errorCode: 'http_error', errorDetail: `redirect not followed (HTTP ${status})` }
  }
  return { errorCode: 'http_error', errorDetail: `HTTP ${status}` }
}

/**
 * 探测一个沙盒 MCP 端点：initialize → tools/list。
 * 任何失败都返回可读的 `errorCode`，不抛异常。
 */
export async function probeSandboxMcp(endpoint: string): Promise<SandboxProbeResult> {
  const started = Date.now()
  const done = (patch: Partial<SandboxProbeResult>): SandboxProbeResult => ({
    ok: false,
    endpoint,
    latencyMs: Date.now() - started,
    ...patch,
  })

  const check = await checkSandboxEndpoint(endpoint)
  if (!check.ok) return done({ errorCode: check.code, errorDetail: check.detail })

  let initRes: Response
  try {
    initRes = await postJsonRpc(endpoint, {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'actora-sandbox', version: '1' },
      },
    })
  } catch (err) {
    return done(fetchFailure(err))
  }
  if (initRes.status !== 200) return done(httpFailure(initRes.status))

  let initBody: any
  try {
    initBody = await readFirstJsonRpc(initRes, MAX_RESPONSE_BYTES)
  } catch (err) {
    return done(readFailure(err))
  }
  if (!initBody || typeof initBody !== 'object' || initBody.jsonrpc !== '2.0') {
    return done({ errorCode: 'not_mcp', errorDetail: 'response is not JSON-RPC 2.0' })
  }
  if (initBody.error) {
    return done({
      errorCode: 'not_mcp',
      errorDetail: `initialize error: ${initBody.error?.message ?? 'unknown'}`,
    })
  }
  if (!initBody.result || typeof initBody.result !== 'object') {
    return done({ errorCode: 'not_mcp', errorDetail: 'initialize returned no result' })
  }
  const serverName =
    typeof initBody.result.serverInfo?.name === 'string' ? initBody.result.serverInfo.name : undefined

  let toolsRes: Response
  try {
    toolsRes = await postJsonRpc(endpoint, { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })
  } catch (err) {
    return done({ ...fetchFailure(err), serverName })
  }
  if (toolsRes.status !== 200) return done({ ...httpFailure(toolsRes.status), serverName })

  let toolsBody: any
  try {
    toolsBody = await readFirstJsonRpc(toolsRes, MAX_RESPONSE_BYTES)
  } catch (err) {
    return done({ ...readFailure(err), serverName })
  }
  const tools = toolsBody?.result?.tools
  if (!Array.isArray(tools)) {
    return done({ errorCode: 'not_mcp', errorDetail: 'tools/list returned no tools array', serverName })
  }
  if (tools.length === 0) {
    return done({ errorCode: 'no_tools', errorDetail: 'server exposes no tools', serverName })
  }

  const readOnlyToolCount = tools.filter(
    (tool: any) => tool?.annotations?.readOnlyHint === true
  ).length

  return {
    ok: true,
    endpoint,
    latencyMs: Date.now() - started,
    toolCount: tools.length,
    readOnlyToolCount,
    serverName,
  }
}

// ── 沙盒只读自测（M2）───────────────────────────────────────────────────────

/** 自测单次上游超时（比探活的 10s 宽一点，工具调用通常更慢）。 */
const SELF_TEST_TIMEOUT_MS = 20_000

export interface SandboxMcpReply {
  ok: boolean
  status?: number
  payload?: unknown
  errorCode?: SandboxProbeCode
  errorDetail?: string
  latencyMs: number
}

/**
 * 向沙盒端点发一次 JSON-RPC（tools/list 或 tools/call）。
 * 每次调用都重新做一遍出网校验（DNS 可能被改指到私网）；失败返回可读错误码。
 */
export async function callSandboxMcp(
  endpoint: string,
  rpc: Record<string, unknown>,
  opts: { timeoutMs?: number; maxBytes?: number } = {},
): Promise<SandboxMcpReply> {
  const started = Date.now()
  const done = (patch: Partial<SandboxMcpReply>): SandboxMcpReply => ({
    ok: false,
    latencyMs: Date.now() - started,
    ...patch,
  })

  const check = await checkSandboxEndpoint(endpoint)
  if (!check.ok) return done({ errorCode: check.code, errorDetail: check.detail })

  let res: Response
  try {
    res = await postJsonRpc(endpoint, rpc, opts.timeoutMs ?? SELF_TEST_TIMEOUT_MS)
  } catch (err) {
    return done(fetchFailure(err))
  }

  // 非 200 一律按 http_error 归类（错误体能读就带上，读不到忽略）。
  if (res.status !== 200) {
    let payload: unknown = null
    try {
      payload = await readFirstJsonRpc(res, opts.maxBytes ?? MAX_RESPONSE_BYTES)
    } catch { /* 错误响应通常没有 JSON-RPC 体 */ }
    return done({ status: res.status, payload, ...httpFailure(res.status) })
  }

  let payload: unknown
  try {
    payload = await readFirstJsonRpc(res, opts.maxBytes ?? MAX_RESPONSE_BYTES)
  } catch (err) {
    return done({ status: res.status, ...readFailure(err) })
  }

  return { ok: true, status: res.status, payload, latencyMs: Date.now() - started }
}
