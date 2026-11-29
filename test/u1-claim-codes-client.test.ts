// ---------------------------------------------------------------------------
// Actora U1 — 领取码远程 port（P6-1b）测试
// ---------------------------------------------------------------------------
// 覆盖验收点：
//   · 三条调用落在 U1 的 /internal/v1/claim-codes 前缀下、POST + JSON、带内部令牌；
//   · idempotency=none：不带 Idempotency-Key、非 2xx 不重试（仅一次 fetch）；
//   · create 拆分裸 { code, claimUrl }；consume 解包 { claim } 且 null 归一为 null；
//   · 非 2xx / G1 信封 ok=false / 传输异常 → 抛 U1RemoteError（fail-closed）。
// ---------------------------------------------------------------------------

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../src/config', () => ({
  config: {
    internalApiToken: 'test-internal-token',
    orchestrateToken: '',
    conversationServiceToken: '',
    port: 3091,
  },
}))

import { claimCodesRemotePort } from '../src/entries/u1-http-clients/claim-codes'
import { U1_ENDPOINTS } from '../src/entries/u1-http-clients/contracts'
import { U1RemoteError } from '../src/entries/u1-http-clients/http'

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
let responder: (call: FetchCall) => Promise<{ status: number; body: unknown }>

function responseOf(status: number, body: unknown) {
  const text = typeof body === 'string' ? body : JSON.stringify(body)
  return {
    status,
    ok: status >= 200 && status < 300,
    text: async () => text,
    json: async () => (typeof body === 'string' ? JSON.parse(body) : body),
  }
}

beforeEach(() => {
  calls = []
  responder = async () => ({ status: 200, body: {} })
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: any, init: any) => {
      const call = { url: String(input), init }
      calls.push(call)
      const { status, body } = await responder(call)
      return responseOf(status, body)
    }),
  )
  vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => new AbortController().signal)
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('claimCodesRemotePort — 端点接线', () => {
  it('createClaim 以 POST JSON 调 /internal/v1/claim-codes 并返回裸 { code, claimUrl }', async () => {
    responder = async () => ({ status: 200, body: { code: 'CLAIM-1', claimUrl: 'https://x/y' } })
    const out = await claimCodesRemotePort.createClaim({
      tenantId: 't-1',
      email: 'a@b.com',
      purpose: 'tenant-plan',
      sessionId: 'cs_1',
      agentId: 7,
      chain: 'bsc',
    })

    expect(out).toEqual({ code: 'CLAIM-1', claimUrl: 'https://x/y' })
    expect(calls).toHaveLength(1)
    const url = new URL(calls[0].url)
    expect(url.origin).toBe('http://127.0.0.1:3091')
    expect(url.pathname).toBe(U1_ENDPOINTS.claimCodesCreate)
    expect(url.pathname).toBe('/internal/v1/claim-codes')
    expect(calls[0].init.method).toBe('POST')
    expect(calls[0].init.headers['Content-Type']).toBe('application/json')
    expect(calls[0].init.headers['X-Internal-Token']).toBe('test-internal-token')
    expect(calls[0].init.headers['Idempotency-Key']).toBeUndefined()
    expect(JSON.parse(calls[0].init.body!)).toMatchObject({ tenantId: 't-1', purpose: 'tenant-plan' })
  })

  it('consumeBySession 发送 { sessionId } 并解包 { claim }', async () => {
    responder = async () => ({ status: 200, body: { claim: { tenantId: 't-1', apiKey: 'ak' } } })
    const out = await claimCodesRemotePort.consumeBySession('cs_1')

    expect(out).toMatchObject({ tenantId: 't-1', apiKey: 'ak' })
    expect(new URL(calls[0].url).pathname).toBe(U1_ENDPOINTS.claimCodesConsumeSession)
    expect(JSON.parse(calls[0].init.body!)).toEqual({ sessionId: 'cs_1' })
  })

  it('consumeByCode 发送 { code } 并在 { claim: null } 时归一为 null', async () => {
    responder = async () => ({ status: 200, body: { claim: null } })
    const out = await claimCodesRemotePort.consumeByCode('CLAIM-404')

    expect(out).toBeNull()
    expect(new URL(calls[0].url).pathname).toBe(U1_ENDPOINTS.claimCodesConsumeCode)
    expect(JSON.parse(calls[0].init.body!)).toEqual({ code: 'CLAIM-404' })
  })
})

describe('claimCodesRemotePort — 失败语义（fail-closed）', () => {
  it('非 2xx 抛 U1RemoteError（带 status 与 code），且不重试', async () => {
    responder = async () => ({
      status: 503,
      body: { error: { code: 'DEPENDENCY_UNAVAILABLE', message: 'down' } },
    })
    await expect(
      claimCodesRemotePort.consumeBySession('cs_1'),
    ).rejects.toBeInstanceOf(U1RemoteError)
    expect(calls).toHaveLength(1)
  })

  it('G1 信封 ok=false 抛 U1RemoteError（带错误码）', async () => {
    responder = async () => ({
      status: 200,
      body: { ok: false, error: { code: 'REJECTED', message: 'nope' } },
    })
    try {
      await claimCodesRemotePort.createClaim({ tenantId: 't-1', email: 'a@b.com', purpose: 'pack' })
      expect.fail('expected U1RemoteError')
    } catch (err) {
      expect(err).toBeInstanceOf(U1RemoteError)
      expect((err as U1RemoteError).code).toBe('REJECTED')
    }
  })

  it('传输异常抛 U1RemoteError（不重试）', async () => {
    responder = async () => {
      throw new Error('ECONNREFUSED')
    }
    await expect(claimCodesRemotePort.consumeByCode('CLAIM-1')).rejects.toBeInstanceOf(U1RemoteError)
    expect(calls).toHaveLength(1)
  })
})
