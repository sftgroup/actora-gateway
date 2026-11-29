// ---------------------------------------------------------------------------
// Actora U3 — HTTP 传输层单测（unwrap 三种 body + 写端点重试）
// ---------------------------------------------------------------------------
// B1：unwrap 必须区分
//   · G1 信封 `{ ok, data, error }`（成功取 data，失败抛错）；
//   · G4 存量业务体 `{ ok:true, quote }` / `{ ok:false, code, message }`（原样返回）；
//   · 裸 DTO（原样返回）。
// B2：仅 idempotency='required' 的端点重试 502/503/504，且所有重试复用同一个键。
// ---------------------------------------------------------------------------
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  postJson,
  unwrapInternalBody,
  U3RemoteError,
} from '../src/entries/u3-http-clients/http'
import { recordUsage, getUsageDropCount } from '../src/entries/u3-http-clients/runtime'

function jsonResponse(body: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  } as unknown as Response
}

const fetchMock = vi.fn()

beforeEach(() => {
  process.env.U3_REMOTE_CALLS = '1'
  process.env.GATEWAY_INTERNAL_URL = 'http://gateway.internal'
  process.env.U3_INTERNAL_TOKEN = 'u3-token'
  delete process.env.U3_REMOTE_TIMEOUT_MS
  fetchMock.mockReset()
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
  delete process.env.U3_REMOTE_CALLS
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('unwrapInternalBody — 三种 body 形状', () => {
  it('G1 信封成功：返回 data', () => {
    expect(unwrapInternalBody({ ok: true, data: { used: 3 }, error: null })).toEqual({ used: 3 })
  })

  it('G1 信封失败：抛 U3RemoteError 并透传 code', () => {
    expect(() =>
      unwrapInternalBody({ ok: false, data: null, error: { code: 'NOT_FOUND', message: 'gone' } }),
    ).toThrowError(
      expect.objectContaining({ code: 'NOT_FOUND', message: 'gone' }) as unknown as Error,
    )
  })

  it('G4 成功体 { ok:true, quote }：原样返回（不能吞成 undefined）', () => {
    const body = { ok: true, quote: { agentId: 7, amount: '1000' } }
    expect(unwrapInternalBody(body)).toEqual(body)
  })

  it('G4 业务失败 { ok:false, code, message }：原样返回，不抛错', () => {
    const body = { ok: false, code: 'PAYMENT_TX_USED', message: 'used' }
    expect(unwrapInternalBody(body)).toEqual(body)
  })

  it('裸 DTO / null：原样返回', () => {
    const dto = { action: 'challenge' }
    expect(unwrapInternalBody(dto)).toBe(dto)
    expect(unwrapInternalBody(null)).toBeNull()
  })
})

describe('postJson — 写端点重试', () => {
  it('required 端点：502 后重试成功，且复用同一个 Idempotency-Key', async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ error: { code: 'UPSTREAM_UNAVAILABLE' } }, 502))
      .mockResolvedValueOnce(jsonResponse({ ok: true, data: { accepted: true } }))

    const out = await postJson<{ accepted: boolean }>('runtimeUsage', {
      tenantId: 't',
      keySource: 'platform',
    })

    expect(out).toEqual({ accepted: true })
    expect(fetchMock).toHaveBeenCalledTimes(2)
    const keys = fetchMock.mock.calls.map(
      ([, init]) => (init.headers as Record<string, string>)['Idempotency-Key'],
    )
    expect(keys[0]).toBeTruthy()
    expect(keys[1]).toBe(keys[0])
  })

  it('read-only 端点：502 不重试、不带幂等键', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ error: { code: 'UPSTREAM_UNAVAILABLE' } }, 502))

    await expect(postJson('runtimeDailyCap', { agentId: 7, limit: 10 })).rejects.toBeInstanceOf(
      U3RemoteError,
    )
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(
      (fetchMock.mock.calls[0][1].headers as Record<string, string>)['Idempotency-Key'],
    ).toBeUndefined()
  })

  it('传输错误重试耗尽后抛错，重试期间键不变', async () => {
    fetchMock.mockRejectedValue(new Error('ECONNRESET'))

    await expect(
      postJson('runtimeUsage', { tenantId: 't', keySource: 'platform' }),
    ).rejects.toBeInstanceOf(U3RemoteError)

    expect(fetchMock).toHaveBeenCalledTimes(3) // 首次 + 2 次重试
    const keys = new Set(
      fetchMock.mock.calls.map(
        ([, init]) => (init.headers as Record<string, string>)['Idempotency-Key'],
      ),
    )
    expect(keys.size).toBe(1)
  })

  it('非可重试状态（400）直接失败', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ error: { code: 'INVALID_REQUEST', message: 'bad' } }, 400),
    )

    await expect(postJson('runtimeUsage', {})).rejects.toMatchObject({
      status: 400,
      code: 'INVALID_REQUEST',
    })
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('调用方显式幂等键被原样使用', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ ok: true, data: null }))

    await postJson('runtimeBillTokens', { tenantId: 't', tokens: 10 }, {
      idempotencyKey: 'credits-bill:run-1',
    })

    expect(
      (fetchMock.mock.calls[0][1].headers as Record<string, string>)['Idempotency-Key'],
    ).toBe('credits-bill:run-1')
  })
})

describe('recordUsage — 丢弃可观测（B4）', () => {
  it('远端失败时计数 +1 并告警，不抛异常', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const before = getUsageDropCount()
    fetchMock.mockRejectedValue(new Error('gateway down'))

    recordUsage({ tenantId: 't', keySource: 'platform_agent', tokensTotal: 10, agentId: 7 })

    await vi.waitFor(() => {
      expect(getUsageDropCount()).toBe(before + 1)
    })
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('usage.record dropped'))
  })
})
