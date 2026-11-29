// ---------------------------------------------------------------------------
// Actora U3 — 内部响应信封 unwrap 语义（G4/G3 共用约定）
// ---------------------------------------------------------------------------
// 四种形状必须区分对待，避免把业务失败当成功、或把业务对象当信封拆空。
// ---------------------------------------------------------------------------
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { postJson, U3RemoteError } from '../src/entries/u3-http-clients/http'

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
  process.env.GATEWAY_INTERNAL_URL = 'http://gateway.internal'
  process.env.U3_INTERNAL_TOKEN = 'u3-token'
  fetchMock.mockReset()
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
  delete process.env.GATEWAY_INTERNAL_URL
  delete process.env.U3_INTERNAL_TOKEN
  vi.unstubAllGlobals()
})

describe('unwrap 响应信封', () => {
  it('{ ok: true, data } → 返回 data', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ ok: true, data: { recorded: 1 } }))
    await expect(postJson('runtimeUsage', {})).resolves.toEqual({ recorded: 1 })
  })

  it('{ ok: true, ...业务字段 } → 返回原 body', async () => {
    const body = { ok: true, quote: { agentId: 7, amount: '1000' } }
    fetchMock.mockResolvedValueOnce(jsonResponse(body))
    await expect(postJson('runtimeUsage', {})).resolves.toEqual(body)
  })

  it('{ ok: false, code } → 返回原 body（业务失败透传，不抛）', async () => {
    const body = { ok: false, code: 'X402_CHAIN_UNSUPPORTED', message: 'base only' }
    fetchMock.mockResolvedValueOnce(jsonResponse(body))
    await expect(postJson('runtimeUsage', {})).resolves.toEqual(body)
  })

  it('{ ok: false, error: {} } → 抛 U3RemoteError', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ ok: false, error: { code: 'INTERNAL_AUTH_FAILED', message: 'bad token' } }),
    )
    const err = await postJson('runtimeUsage', {}).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(U3RemoteError)
    expect(err).toMatchObject({ code: 'INTERNAL_AUTH_FAILED', message: 'bad token' })
  })
})
