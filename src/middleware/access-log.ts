// ---------------------------------------------------------------------------
// Actora — 请求级 access log（可观测性 P1，issue #87）
// ---------------------------------------------------------------------------
// 每请求一行，供 pm2/stdout 侧 grep 与按窗口聚合：
//   [access] ts_utc=… requestId=… method=… path=… status=… duration_ms=… unit=…
// · requestId：复用入站 X-Request-Id；缺失则入口生成并回写响应头，同时写回
//   req.headers 供代理透传下游（与 P0 失败行同源，可端到端串联）。
// · level：2xx/3xx=info，4xx=warn，5xx=error。
// · path 只记 pathname（剔除 query，避免 token 等敏感参数落盘）。
// · unit：代理路由在 res.locals.unit 标注 u1/u2/u3；本地处理默认 u0。
// ---------------------------------------------------------------------------

import { randomUUID } from 'node:crypto'
import type { NextFunction, Request, Response } from 'express'
import { noteContractVersion, noteRequest } from '../lib/metrics'

const LOCAL_UNIT = 'u0'

function headerValue(value: string | string[] | undefined): string {
  return ((Array.isArray(value) ? value[0] : value) ?? '').trim()
}

export function accessLog(req: Request, res: Response, next: NextFunction): void {
  const startedAt = process.hrtime.bigint()
  const requestId = headerValue(req.headers['x-request-id']) || randomUUID()
  req.headers['x-request-id'] = requestId
  res.locals.requestId = requestId
  res.setHeader('X-Request-Id', requestId)

  let logged = false
  const write = (): void => {
    if (logged) return
    logged = true
    const unit = String(res.locals.unit || LOCAL_UNIT)
    const status = res.statusCode
    const durationMs = Number(process.hrtime.bigint() - startedAt) / 1e6
    // close 早于 finish = 客户端提前断开：保留已发送状态并显式标注，避免误读为完整响应。
    const aborted = res.writableFinished ? '' : ' aborted=true'
    const line =
      `[access] ts_utc=${new Date().toISOString()} requestId=${requestId} ` +
      `method=${req.method} path=${req.originalUrl.split('?')[0]} ` +
      `status=${status} duration_ms=${durationMs.toFixed(1)} unit=${unit}${aborted}`
    if (status >= 500) console.error(line)
    else if (status >= 400) console.warn(line)
    else console.log(line)
    noteContractVersion(req.headers['x-contract-version'])
    noteRequest(unit, status)
  }
  res.on('finish', write)
  res.on('close', write)
  next()
}
