// ---------------------------------------------------------------------------
// 单元代理：U0 壳 → actora-u1 / actora-u2 / actora-u3
// ---------------------------------------------------------------------------
// 验证透明转发（方法 / 路径 / 原始字节）、流式响应、首字节超时与
// 响应开始后解除超时，以及上游不可达时的 502。
// ---------------------------------------------------------------------------

import express from 'express'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import request from 'supertest'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createU3Proxy, createUnitProxy } from '../src/proxy/u3-proxy'

interface Recorded {
  method?: string
  path?: string
  headers?: http.IncomingHttpHeaders
  body: string
}

function startUpstream(handler: (r: Recorded, res: http.ServerResponse) => void) {
  const recorded: Recorded = { body: '' }
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c) => chunks.push(c as Buffer))
    req.on('end', () => {
      recorded.method = req.method
      recorded.path = req.url
      recorded.headers = req.headers
      recorded.body = Buffer.concat(chunks).toString('utf8')
      handler(recorded, res)
    })
  })
  return { server, recorded }
}

function listen(server: http.Server): Promise<number> {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port))
  })
}

function buildApp(port: number, opts: { unit?: string; timeoutMs?: number } = {}) {
  const app = express()
  app.use(express.json({
    limit: '1mb',
    verify: (req: any, _res, buf) => { req.rawBody = buf },
  }))
  const target = `http://127.0.0.1:${port}`
  const proxy = opts.unit
    ? createUnitProxy({ target, unit: opts.unit, timeoutMs: opts.timeoutMs })
    : createU3Proxy({ target, timeoutMs: opts.timeoutMs })
  app.use('/mcp', proxy)
  app.use('/api/v1/chain', proxy)
  return app
}

const servers: http.Server[] = []
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise<void>((r) => s.close(() => r()))))
})

describe('createU3Proxy', () => {
  it('保留挂载前缀与原始 JSON-RPC 字节，并回传上游响应', async () => {
    const { server, recorded } = startUpstream((r, res) => {
      res.writeHead(200, { 'content-type': 'application/json', 'x-upstream': 'u3' })
      res.end(JSON.stringify({ id: 1, method: r.method }))
    })
    servers.push(server)
    const port = await listen(server)
    const app = buildApp(port)

    const payload = { jsonrpc: '2.0', id: 1, method: 'tools/list' }
    const res = await request(app).post('/mcp').send(payload)

    expect(res.status).toBe(200)
    expect(res.headers['x-upstream']).toBe('u3')
    expect(recorded.method).toBe('POST')
    expect(recorded.path).toBe('/mcp')
    expect(recorded.body).toBe(JSON.stringify(payload))
    expect(recorded.headers?.['content-length']).toBe(String(Buffer.byteLength(JSON.stringify(payload))))
  })

  it('透传 /api/v1/chain 子路径与查询串', async () => {
    const { server, recorded } = startUpstream((_r, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end('{"ok":true}')
    })
    servers.push(server)
    const port = await listen(server)
    const app = buildApp(port)

    const res = await request(app).get('/api/v1/chain/health?chain=bsc')

    expect(res.status).toBe(200)
    expect(recorded.path).toBe('/api/v1/chain/health?chain=bsc')
  })

  it('非 JSON 请求体明确返回 415，不静默丢弃 body', async () => {
    const app = buildApp(1) // 415 在连接上游前返回
    const res = await request(app)
      .post('/mcp')
      .set('content-type', 'text/plain')
      .send('not-json')

    expect(res.status).toBe(415)
    expect(res.body.error.code).toBe('UNSUPPORTED_MEDIA_TYPE')
    expect(res.body.error.retryable).toBe(false)
  })

  it('上游不可达时返回 502 UPSTREAM_UNAVAILABLE', async () => {
    // 先占一个端口再关闭，得到一个大概率无人监听的端口。
    const dead = http.createServer()
    const port = await listen(dead)
    await new Promise<void>((r) => dead.close(() => r()))
    const app = buildApp(port)

    const res = await request(app).post('/mcp').send({ jsonrpc: '2.0', id: 1, method: 'ping' })

    expect(res.status).toBe(502)
    expect(res.body.error.code).toBe('UPSTREAM_UNAVAILABLE')
    expect(res.body.error.retryable).toBe(true)
  })
})

describe('createUnitProxy', () => {
  it('unit 标识进入 502 错误体，便于定位具体单元', async () => {
    const dead = http.createServer()
    const port = await listen(dead)
    await new Promise<void>((r) => dead.close(() => r()))
    const app = buildApp(port, { unit: 'u1' })

    const res = await request(app).post('/mcp').send({ jsonrpc: '2.0', id: 1, method: 'ping' })

    expect(res.status).toBe(502)
    expect(res.body.error.code).toBe('UPSTREAM_UNAVAILABLE')
    expect(res.body.error.message).toBe('actora-u1 unavailable')
    expect(res.body.error.retryable).toBe(true)
  })

  it('代理失败行含 ISO8601(UTC) 时间戳与 requestId，可秒级 grep', async () => {
    const dead = http.createServer()
    const port = await listen(dead)
    await new Promise<void>((r) => dead.close(() => r()))
    const app = buildApp(port, { unit: 'u1' })

    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const res = await request(app)
        .post('/mcp')
        .set('x-request-id', 'rid-p0-abc123')
        .send({ jsonrpc: '2.0', id: 1, method: 'ping' })

      expect(res.status).toBe(502)
      const line = errSpy.mock.calls.map((c) => String(c[0])).find((l) => l.includes('[u1-proxy]'))
      expect(line).toBeTruthy()
      // 时间戳：ISO8601 UTC（秒级可见），requestId 可选但存在时须落盘。
      expect(line).toMatch(/ts_utc=\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z/)
      expect(line).toContain('requestId=rid-p0-abc123')
      expect(line).toContain('failed:')
    } finally {
      errSpy.mockRestore()
    }
  })

  it('首字节等待超时：上游不响应时按 timeoutMs 断开并回 502', async () => {
    // 上游收到完整请求后保持沉默，触发代理的首字节超时。
    const { server } = startUpstream(() => {})
    servers.push(server)
    const port = await listen(server)
    const app = buildApp(port, { timeoutMs: 50 })

    const res = await request(app).post('/mcp').send({ jsonrpc: '2.0', id: 1, method: 'ping' })

    expect(res.status).toBe(502)
    expect(res.body.error.code).toBe('UPSTREAM_UNAVAILABLE')
  })

  it('SSE 首字节到达后解除超时：慢速流式响应不被误断', async () => {
    const { server } = startUpstream((_r, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write('data: first\n\n')
      setTimeout(() => {
        res.write('data: second\n\n')
        res.end()
      }, 200)
    })
    servers.push(server)
    const port = await listen(server)
    // 首字节超时 50ms 远小于 SSE 帧间隔 200ms：若未在首字节后解除超时会被误断。
    const app = buildApp(port, { timeoutMs: 50 })

    const res = await request(app).post('/mcp').send({ jsonrpc: '2.0', id: 1, method: 'tools/list' })

    expect(res.status).toBe(200)
    expect(res.text).toContain('data: first')
    expect(res.text).toContain('data: second')
  })
})
