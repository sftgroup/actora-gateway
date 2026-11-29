// ---------------------------------------------------------------------------
// Actora — 单元反向代理（U0 壳 → U1/U2/U3 进程）
// ---------------------------------------------------------------------------
// 只做透明转发：保持方法、路径、请求体与流式响应（MCP SSE）原样。
// 归属规则见 docs/ROUTE_OWNERSHIP.md。
//
// U3 挂载点（/mcp、/api/v1/chain → actora-u3 :3093）自 P1 阶段三起固定由
// createU3Proxy 提供，主站不再保留本地 MCP/链上路由（回滚 = 回退网关版本）。
// P4-0 起本文件参数化为 createUnitProxy，供 U1/U2 前缀在后续序接管时复用；
// 本序只提供组件，不新增任何挂载点。
//
// 请求体来源：index.ts 的 express.json({ verify }) 已把原始字节存到 req.rawBody，
// 这里直接转发原始字节，避免重新序列化改变 JSON-RPC 载荷。
// ---------------------------------------------------------------------------

import { Router, Request, Response } from 'express'
import http from 'node:http'
import https from 'node:https'
import { URL } from 'node:url'
import { noteProxyUpstreamUnavailable } from '../lib/metrics'

export interface UnitProxyOptions {
  /** 目标地址，如 http://127.0.0.1:3091 */
  target: string
  /** 首字节等待超时（毫秒）；MCP 工具链路可达 65s，可用 U3_PROXY_TIMEOUT_MS 覆盖。 */
  timeoutMs?: number
  /** 发布单元标识，用于日志前缀与错误体，如 'u1' | 'u2' | 'u3'。 */
  unit: string
}

/** U3 挂载点的历史入参（unit 固定为 'u3'）。 */
export type U3ProxyOptions = Omit<UnitProxyOptions, 'unit'>

const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
])

function buildHeaders(req: Request, target: URL): Record<string, string | string[]> {
  const headers: Record<string, string | string[]> = {}
  for (const [name, value] of Object.entries(req.headers)) {
    if (value === undefined) continue
    if (HOP_BY_HOP.has(name.toLowerCase())) continue
    headers[name] = value
  }
  headers.host = target.host
  headers['x-forwarded-host'] = req.headers.host ?? ''
  headers['x-forwarded-proto'] = req.protocol
  const existingFor = req.headers['x-forwarded-for']
  headers['x-forwarded-for'] = existingFor
    ? `${Array.isArray(existingFor) ? existingFor.join(', ') : existingFor}, ${req.ip ?? ''}`
    : req.ip ?? ''
  return headers
}

function forward(req: Request, res: Response, target: URL, timeoutMs: number, unit: string): void {
  // 标注本请求的转发目标单元，供 access log 记录 unit 维度（本中间件先于 access log 的 finish 回调执行）。
  res.locals.unit = unit
  const basePath = target.pathname.replace(/\/+$/, '')
  const path = `${basePath}${req.originalUrl || req.url}`
  const transport = target.protocol === 'https:' ? https : http

  // 原始字节优先；GET/HEAD 或未被 body parser 覆盖的请求没有 rawBody。
  const rawBody: Buffer | undefined = (req as any).rawBody
  const hasBody = rawBody !== undefined && rawBody.length > 0

  // 非 JSON 请求体会绕过 express.json 的 verify（rawBody 缺失）。此时若声明了
  // content-length 或使用 chunked，明确回 415，避免把「空 body」转成下游的解析错误。
  const expectsBody = req.method === 'POST' || req.method === 'PUT' || req.method === 'PATCH'
  const declaredLength = Number(req.headers['content-length'] ?? 0)
  const isChunked = String(req.headers['transfer-encoding'] ?? '').toLowerCase().includes('chunked')
  if (expectsBody && !hasBody && (declaredLength > 0 || isChunked)) {
    res.status(415).json({
      error: {
        code: 'UNSUPPORTED_MEDIA_TYPE',
        message: `${unit.toUpperCase()} proxy only forwards JSON bodies (application/json)`,
        requestId: req.headers['x-request-id'] ?? null,
        retryable: false,
      },
    })
    return
  }

  const headers = buildHeaders(req, target)
  if (hasBody) {
    headers['content-length'] = String(rawBody!.length)
  } else if (expectsBody) {
    headers['content-length'] = '0'
  }

  const proxyReq = transport.request(
    {
      protocol: target.protocol,
      hostname: target.hostname,
      port: target.port || (target.protocol === 'https:' ? 443 : 80),
      method: req.method,
      path,
      headers,
    },
    (proxyRes) => {
      // 首字节已到：后续是流式响应（MCP SSE），不再套用等待超时。
      proxyReq.setTimeout(0)
      const outHeaders: Record<string, string | string[]> = {}
      for (const [name, value] of Object.entries(proxyRes.headers)) {
        if (value === undefined) continue
        if (HOP_BY_HOP.has(name.toLowerCase())) continue
        outHeaders[name] = value
      }
      res.writeHead(proxyRes.statusCode ?? 502, outHeaders)
      // SSE/长流：立即下发已到达的响应头，避免头被压到首个 body chunk 才刷出
      //（否则 a2a 等 idle SSE 的 TTFB 会被拖到 15s 心跳）。
      // 安全：502/415 改写发生在 proxyReq.on('error')/415 分支，均早于本回调，
      // 进入本回调后 headersSent 语义不变，后续错误仍走 proxyRes.on('error')→destroy。
      res.flushHeaders()
      // 上游响应流中途出错：主动断开客户端，避免连接悬挂。
      proxyRes.on('error', (err) => res.destroy(err))
      proxyRes.pipe(res)
    },
  )

  // 首字节等待超时：socket 空闲计时，响应开始后由回调里的 setTimeout(0) 解除。
  proxyReq.setTimeout(timeoutMs, () => {
    proxyReq.destroy(new Error(`${unit} proxy timeout after ${timeoutMs}ms`))
  })

  proxyReq.on('error', (err) => {
    if (res.headersSent) {
      res.destroy(err)
      return
    }
    // P0 可观测性：失败行带 ISO8601(UTC) 时间戳 + requestId，便于逐次归因与秒级 grep。
    // 仅增强日志；502 状态码与 UPSTREAM_UNAVAILABLE 响应体语义不变。
    // 可观测性 P1（issue #87）：按被调单元计数，供 [metrics] 窗口汇总。
    noteProxyUpstreamUnavailable(unit)
    const ridHeader = req.headers['x-request-id']
    const rid = (Array.isArray(ridHeader) ? ridHeader[0] : ridHeader) || '-'
    console.error(
      `[${unit}-proxy] ts_utc=${new Date().toISOString()} requestId=${rid} ` +
        `${req.method} ${req.originalUrl} → ${target.origin} failed: ${err.message}`,
    )
    res.status(502).json({
      error: {
        code: 'UPSTREAM_UNAVAILABLE',
        message: `actora-${unit} unavailable`,
        requestId: req.headers['x-request-id'] ?? null,
        retryable: true,
      },
    })
  })

  // 客户端提前断开时，及时释放上游连接，避免孤儿请求。
  res.on('close', () => {
    if (!res.writableEnded) proxyReq.destroy()
  })

  if (hasBody) proxyReq.end(rawBody)
  else proxyReq.end()
}

/** 返回一个挂载即全量转发的 Router（保留 req.originalUrl 的挂载前缀）。 */
export function createUnitProxy(opts: UnitProxyOptions): Router {
  const target = new URL(opts.target)
  const timeoutMs = opts.timeoutMs ?? 65_000
  const unit = opts.unit
  const router = Router()
  router.use((req, res) => forward(req, res, target, timeoutMs, unit))
  return router
}

/** U3 挂载点的薄包装：行为与错误体与历史版本逐字一致。 */
export function createU3Proxy(opts: U3ProxyOptions): Router {
  return createUnitProxy({ ...opts, unit: 'u3' })
}

/** U1 挂载点（G2+G4 前缀 → actora-u1 :3091）的薄包装。 */
export function createU1Proxy(opts: U3ProxyOptions): Router {
  return createUnitProxy({ ...opts, unit: 'u1' })
}

/** U2 挂载点（G3+G5 前缀 → actora-u2 :3092）的薄包装。 */
export function createU2Proxy(opts: U3ProxyOptions): Router {
  return createUnitProxy({ ...opts, unit: 'u2' })
}

// ── P6-0 骨架：组级代理（G2/G4/G3/G5）──────────────────────────────────────

/** G2 代理（市场与 Agent 身份 → actora-g2，默认 :3091）。P6-1 接管挂载。 */
export function createG2Proxy(opts: U3ProxyOptions): Router {
  return createUnitProxy({ ...opts, unit: 'g2' })
}

/** G4 代理（支付与计费 → actora-g4，默认 :3094）。P6-1 接管挂载。 */
export function createG4Proxy(opts: U3ProxyOptions): Router {
  return createUnitProxy({ ...opts, unit: 'g4' })
}

/** G3 代理（AI 运行时与协作 → actora-g3，默认 :3092）。P6-2 接管挂载。 */
export function createG3Proxy(opts: U3ProxyOptions): Router {
  return createUnitProxy({ ...opts, unit: 'g3' })
}

/** G5 代理（回执与声誉 → actora-g5，默认 :3095）。P6-2 接管挂载。 */
export function createG5Proxy(opts: U3ProxyOptions): Router {
  return createUnitProxy({ ...opts, unit: 'g5' })
}
