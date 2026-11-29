// ---------------------------------------------------------------------------
// 可观测性 P1：请求级 access log（issue #87）
// ---------------------------------------------------------------------------
// 覆盖：requestId 生成/回显、query 剔除、按状态分级（log/warn/error）、
// unit 标注（本地 u0 / 代理 u2）与代理失败行 requestId 串联。
// ---------------------------------------------------------------------------

import express from 'express'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import request from 'supertest'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { accessLog } from '../src/middleware/access-log'
import { createUnitProxy } from '../src/proxy/u3-proxy'
import { resetMetrics, takeMetrics } from '../src/lib/metrics'

const servers: http.Server[] = []

function listen(server: http.Server): Promise<number> {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port))
  })
}

async function deadPort(): Promise<number> {
  const dead = http.createServer()
  const port = await listen(dead)
  await new Promise<void>((r) => dead.close(() => r()))
  return port
}

function lines(spy: { mock: { calls: unknown[][] } }): string[] {
  return spy.mock.calls.map((c) => String(c[0]))
}

function baseApp(): express.Express {
  const app = express()
  app.use(express.json({
    limit: '1mb',
    verify: (req: any, _res, buf) => { req.rawBody = buf },
  }))
  app.use(accessLog)
  app.get('/ok', (_req, res) => { res.status(200).json({ ok: true }) })
  app.get('/bad', (_req, res) => { res.status(400).json({ ok: false }) })
  app.get('/boom', (_req, res) => { res.status(500).json({ ok: false }) })
  return app
}

beforeEach(() => {
  resetMetrics()
})

afterEach(async () => {
  vi.restoreAllMocks()
  await Promise.all(servers.splice(0).map((s) => new Promise<void>((r) => s.close(() => r()))))
})

describe('accessLog — requestId 与请求行', () => {
  it('缺失 X-Request-Id 时生成并回写响应头，行内含 method/path/status/duration/unit', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    const res = await request(baseApp()).get('/ok?token=secret')

    expect(res.status).toBe(200)
    const rid = res.headers['x-request-id']
    expect(rid).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)

    const line = lines(logSpy).find((l) => l.includes('[access]'))
    expect(line).toBeTruthy()
    expect(line).toContain(`requestId=${rid}`)
    expect(line).toContain('method=GET')
    // query 被剔除，敏感参数不落盘。
    expect(line).toContain('path=/ok ')
    expect(line).not.toContain('token=secret')
    expect(line).toContain('status=200')
    expect(line).toContain('unit=u0')
    expect(line).toMatch(/duration_ms=\d+\.\d/)
  })

  it('复用入站 X-Request-Id 并原样回显', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    const res = await request(baseApp()).get('/ok').set('x-request-id', 'rid-in-1')

    expect(res.headers['x-request-id']).toBe('rid-in-1')
    const line = lines(logSpy).find((l) => l.includes('[access]'))
    expect(line).toContain('requestId=rid-in-1')
  })

  it('4xx 走 warn、5xx 走 error', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

    await request(baseApp()).get('/bad').set('x-request-id', 'rid-4xx')
    await request(baseApp()).get('/boom').set('x-request-id', 'rid-5xx')

    const warnLine = lines(warnSpy).find((l) => l.includes('[access]'))
    expect(warnLine).toContain('status=400')
    expect(warnLine).toContain('requestId=rid-4xx')

    const errLine = lines(errSpy).find((l) => l.includes('[access]'))
    expect(errLine).toContain('status=500')
    expect(errLine).toContain('requestId=rid-5xx')

    // 4xx/5xx 不应落到 info 流。
    expect(lines(logSpy).some((l) => l.includes('[access]'))).toBe(false)
  })
})

describe('accessLog — 代理 unit 与失败行串联', () => {
  it('代理请求记 unit=u2，且 access 行与 [u2-proxy] 失败行 requestId 同源', async () => {
    const port = await deadPort()
    const app = baseApp()
    app.use('/mcp', createUnitProxy({ target: `http://127.0.0.1:${port}`, unit: 'u2' }))

    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const res = await request(app)
      .post('/mcp')
      .set('x-request-id', 'rid-p1-9')
      .send({ jsonrpc: '2.0', id: 1, method: 'ping' })

    expect(res.status).toBe(502)
    const all = lines(errSpy)

    const accessLine = all.find((l) => l.includes('[access]'))
    expect(accessLine).toContain('status=502')
    expect(accessLine).toContain('unit=u2')
    expect(accessLine).toContain('requestId=rid-p1-9')

    const proxyLine = all.find((l) => l.includes('[u2-proxy]'))
    expect(proxyLine).toContain('requestId=rid-p1-9')
  })
})

describe('accessLog — 契约版本计数', () => {
  it('X-Contract-Version 计入窗口，缺失计 unversioned', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {})
    await request(baseApp()).get('/ok').set('x-contract-version', '2026-11-23')
    await request(baseApp()).get('/ok')

    const m = takeMetrics()
    expect(m.contractVersion['2026-11-23']).toBe(1)
    expect(m.contractVersion.unversioned).toBe(1)
  })
})
