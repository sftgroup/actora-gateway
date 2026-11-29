// ---------------------------------------------------------------------------
// 可观测性 P1：窗口指标计数与 [metrics] 汇总行（issue #87）
// ---------------------------------------------------------------------------
// 覆盖：窗口计数/清零语义、汇总行字段与 unit 补 0、以及「代理 502 + access log」
// 集成下 requestId 串联与 proxy_upstream_unavailable_total{u2} 计数。
// ---------------------------------------------------------------------------

import express from 'express'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import request from 'supertest'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  formatMetricsLine,
  noteContractVersion,
  noteProxyUpstreamUnavailable,
  noteRequest,
  resetMetrics,
  takeMetrics,
  type MetricsWindow,
} from '../src/lib/metrics'
import { accessLog } from '../src/middleware/access-log'
import { createUnitProxy } from '../src/proxy/u3-proxy'

const servers: http.Server[] = []

function listen(server: http.Server): Promise<number> {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port))
  })
}

/** 占一个端口再关闭，得到一个大概率无人监听的端口。 */
async function deadPort(): Promise<number> {
  const dead = http.createServer()
  const port = await listen(dead)
  await new Promise<void>((r) => dead.close(() => r()))
  return port
}

afterEach(async () => {
  vi.restoreAllMocks()
  await Promise.all(servers.splice(0).map((s) => new Promise<void>((r) => s.close(() => r()))))
})

beforeEach(() => {
  resetMetrics()
})

describe('窗口计数', () => {
  it('按 unit 累计、按状态分级，takeMetrics 后清零', () => {
    noteRequest('u0', 200)
    noteRequest('u2', 404)
    noteRequest('u2', 503)
    noteProxyUpstreamUnavailable('u2')

    const first = takeMetrics(Date.now())
    expect(first.requests).toEqual({ u0: 1, u2: 2 })
    expect(first.status4xx).toBe(1)
    expect(first.status5xx).toBe(1)
    expect(first.upstreamUnavailable).toEqual({ u2: 1 })

    // 取走即清零：下一次窗口从 0 起算。
    const second = takeMetrics(Date.now())
    expect(second.requests).toEqual({})
    expect(second.status4xx).toBe(0)
    expect(second.status5xx).toBe(0)
    expect(second.upstreamUnavailable).toEqual({})
  })
})

describe('formatMetricsLine', () => {
  it('渲染固定字段；无流量的 unit 补 0，requests_total 为各 unit 求和', () => {
    const m: MetricsWindow = {
      windowSec: 60,
      requests: { u0: 3, u2: 2 },
      status4xx: 1,
      status5xx: 1,
      upstreamUnavailable: { u2: 1 },
      contractVersion: { unversioned: 4, '2026-11-23': 1 },
    }
    const line = formatMetricsLine(m, new Date('2026-11-27T00:00:00.000Z'))

    expect(line).toBe(
      '[metrics] ts_utc=2026-11-27T00:00:00.000Z ' +
        `pid=${process.pid} window_s=60 requests_total=5 status_4xx=1 status_5xx=1 ` +
        'proxy_upstream_unavailable_total{u1}=0 ' +
        'proxy_upstream_unavailable_total{u2}=1 ' +
        'proxy_upstream_unavailable_total{u3}=0 ' +
        'contract_version{unversioned}=4 contract_version{2026-11-23}=1',
    )
  })

  it('空窗口时 contract_version{unversioned}=0，其余版本按标签排序', () => {
    const empty: MetricsWindow = {
      windowSec: 0,
      requests: {},
      status4xx: 0,
      status5xx: 0,
      upstreamUnavailable: {},
      contractVersion: {},
    }
    expect(formatMetricsLine(empty)).toContain('contract_version{unversioned}=0')

    const m: MetricsWindow = {
      ...empty,
      contractVersion: { '2026-11-26': 2, unversioned: 1 },
    }
    const line = formatMetricsLine(m)
    expect(line).toContain('contract_version{unversioned}=1')
    expect(line).toContain('contract_version{2026-11-26}=2')
    expect(line.indexOf('contract_version{unversioned}')).toBeLessThan(
      line.indexOf('contract_version{2026-11-26}'),
    )
  })
})

describe('契约版本计数', () => {
  it('缺失记 unversioned，值经净化，未知键超上限归 other', () => {
    noteContractVersion(undefined)
    noteContractVersion('2026-11-23')
    noteContractVersion('bad value\nINJECT')

    // 触发键数上限：持续引入新的合法键，超出部分应折叠进 other。
    for (let i = 0; i < 13; i += 1) noteContractVersion(`v.${i}`)

    const m = takeMetrics()
    expect(m.contractVersion.unversioned).toBe(1)
    expect(m.contractVersion['2026-11-23']).toBe(1)
    // 非白名单字符（空格/换行）被剔除，避免日志注入。
    expect(m.contractVersion.badvalueINJECT).toBe(1)
    expect(m.contractVersion.other).toBeGreaterThanOrEqual(1)
  })
})

describe('代理 502 集成', () => {
  it('access 行与代理失败行 requestId 同源，且按 unit 计入 502 指标', async () => {
    const port = await deadPort()
    const app = express()
    app.use(express.json({
      limit: '1mb',
      verify: (req: any, _res, buf) => { req.rawBody = buf },
    }))
    app.use(accessLog)
    app.use('/mcp', createUnitProxy({ target: `http://127.0.0.1:${port}`, unit: 'u2' }))

    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const res = await request(app)
      .post('/mcp')
      .set('x-request-id', 'rid-p1-1')
      .send({ jsonrpc: '2.0', id: 1, method: 'ping' })

    expect(res.status).toBe(502)
    const lines = errSpy.mock.calls.map((c) => String(c[0]))

    const accessLine = lines.find((l) => l.includes('[access]'))
    expect(accessLine).toBeTruthy()
    expect(accessLine).toContain('status=502')
    expect(accessLine).toContain('unit=u2')
    expect(accessLine).toContain('requestId=rid-p1-1')

    const proxyLine = lines.find((l) => l.includes('[u2-proxy]'))
    expect(proxyLine).toBeTruthy()
    expect(proxyLine).toContain('requestId=rid-p1-1')

    const m = takeMetrics()
    expect(m.upstreamUnavailable.u2).toBe(1)
    expect(m.requests.u2).toBe(1)
    expect(m.status5xx).toBe(1)
  })
})
