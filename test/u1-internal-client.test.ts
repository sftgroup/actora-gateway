// ---------------------------------------------------------------------------
// Actora Gateway — U0 → U1 内部租户契约客户端（G1）
// ---------------------------------------------------------------------------
// 回归目标（P4-1 复核实测的 P0）：调用必须落在 U1 的 /internal/v1/tenant 前缀下。
// 裸后缀会命中 U1 兜底 404 并被原样透传给租户端，且不产生 5xx、不告警。
// 同时锁定：GET 带 tenantId、POST/DELETE body 合并 tenantId、非 2xx 原样返回、
// 三条写端点按注册表 (method,path) 取超时（challenge 5s / register 10s / delete 5s）。
// ---------------------------------------------------------------------------
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { callU1Tenant } from '../src/platform/services/u1-internal-client'

interface FetchCall {
  url: string
  init: {
    method: string
    headers: Record<string, string>
    body?: string
    signal?: AbortSignal
  }
}

let calls: FetchCall[] = []
let timeoutSpy: ReturnType<typeof vi.spyOn>
let nextResponse: { status: number; text: string } = { status: 200, text: '{"ok":true}' }

beforeEach(() => {
  calls = []
  nextResponse = { status: 200, text: '{"ok":true}' }
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: any, init: any) => {
      calls.push({ url: String(input), init })
      return {
        status: nextResponse.status,
        ok: nextResponse.status >= 200 && nextResponse.status < 300,
        text: async () => nextResponse.text,
      }
    }),
  )
  timeoutSpy = vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => new AbortController().signal)
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('callU1Tenant 路径拼接（P0 回归）', () => {
  it('GET 实际 URL 必须以 /internal/v1/tenant 为前缀并带 tenantId', async () => {
    await callU1Tenant('GET', '/x402-settlement-quota', { tenantId: 't-1' })

    expect(calls).toHaveLength(1)
    const url = new URL(calls[0].url)
    expect(url.origin).toBe('http://127.0.0.1:3091')
    expect(url.pathname).toBe('/internal/v1/tenant/x402-settlement-quota')
    expect(url.searchParams.get('tenantId')).toBe('t-1')
    expect(calls[0].init.method).toBe('GET')
    expect(calls[0].init.body).toBeUndefined()
  })

  it('GET 的附加 query 与 tenantId 一并携带', async () => {
    await callU1Tenant('GET', '/credits', { tenantId: 't-1', query: { scope: 'token' } })

    const url = new URL(calls[0].url)
    expect(url.pathname).toBe('/internal/v1/tenant/credits')
    expect(url.searchParams.get('tenantId')).toBe('t-1')
    expect(url.searchParams.get('scope')).toBe('token')
  })

  it('POST body 合并 tenantId，路径带前缀', async () => {
    await callU1Tenant('POST', '/x402-payee/challenge', {
      tenantId: 't-1',
      body: { address: '0xabc' },
    })

    const url = new URL(calls[0].url)
    expect(url.pathname).toBe('/internal/v1/tenant/x402-payee/challenge')
    expect(calls[0].init.method).toBe('POST')
    expect(JSON.parse(calls[0].init.body!)).toEqual({ address: '0xabc', tenantId: 't-1' })
    expect(calls[0].init.headers['Content-Type']).toBe('application/json')
  })

  it('DELETE body 合并 tenantId，路径带前缀', async () => {
    await callU1Tenant('DELETE', '/x402-payee', { tenantId: 't-1' })

    const url = new URL(calls[0].url)
    expect(url.pathname).toBe('/internal/v1/tenant/x402-payee')
    expect(calls[0].init.method).toBe('DELETE')
    expect(JSON.parse(calls[0].init.body!)).toEqual({ tenantId: 't-1' })
  })
})

describe('callU1Tenant 状态与错误透传', () => {
  it('非 2xx 原样返回 status/body，不抛错', async () => {
    nextResponse = { status: 404, text: '{"error":"Not found"}' }
    const result = await callU1Tenant('GET', '/x402-payee', { tenantId: 't-1' })

    expect(result.status).toBe(404)
    expect(result.body).toEqual({ error: 'Not found' })
  })

  it('非 JSON 响应包装为 error 字段', async () => {
    nextResponse = { status: 502, text: 'upstream down' }
    const result = await callU1Tenant('GET', '/credits', { tenantId: 't-1' })

    expect(result.status).toBe(502)
    expect(result.body).toEqual({ error: 'upstream down' })
  })
})

describe('callU1Tenant 超时口径', () => {
  it('challenge 写显式 5s', async () => {
    await callU1Tenant('POST', '/x402-payee/challenge', { tenantId: 't-1' })
    expect(timeoutSpy).toHaveBeenCalledWith(5_000)
  })

  it('收款地址登记（POST）显式 10s', async () => {
    await callU1Tenant('POST', '/x402-payee', { tenantId: 't-1' })
    expect(timeoutSpy).toHaveBeenCalledWith(10_000)
  })

  it('收款地址撤销（DELETE）显式 5s', async () => {
    await callU1Tenant('DELETE', '/x402-payee', { tenantId: 't-1' })
    expect(timeoutSpy).toHaveBeenCalledWith(5_000)
  })

  it('读端点按注册表超时（settlement-quota 3s）', async () => {
    await callU1Tenant('GET', '/x402-settlement-quota', { tenantId: 't-1' })
    expect(timeoutSpy).toHaveBeenCalledWith(3_000)
  })
})
