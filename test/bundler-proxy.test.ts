// Actora Gateway — 标准 ERC-4337 Bundler RPC 代理单测。
// 覆盖：Bearer 凭据不下发客户端（网关代持）、链白名单、方法白名单、
//       上游原样透传（含 HTTP 200 + error.data.httpStatus=402 语义）。
import express from 'express'
import request from 'supertest'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('../src/config', () => ({
  config: {
    aaRelayChain: 'bsc',
    aaBundlerUrl: 'https://keel.test',
    aaBundlerApiKey: 'sk_wallet_test',
  },
}))

vi.mock('../src/lib/aa-relay', () => ({
  isAaChain: (v: unknown) => ['bsc', 'ethereum', 'base'].includes(String(v)),
}))

import bundlerRouter from '../src/routes/bundler'

function app() {
  const a = express()
  a.use(express.json())
  a.use('/bundler', bundlerRouter)
  return a
}

const rpcBody = (method: string) => ({ jsonrpc: '2.0', id: 1, method, params: [] })

describe('POST /bundler — 标准 Bundler RPC 代理', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('默认链 + Bearer sk_wallet_*（客户端不再持有凭据）', async () => {
    const upstreamBody = { jsonrpc: '2.0', id: 1, result: '0x38' }
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify(upstreamBody),
    }))
    vi.stubGlobal('fetch', fetchMock)

    const res = await request(app()).post('/bundler').send(rpcBody('eth_chainId'))
    expect(res.status).toBe(200)
    expect(res.body).toEqual(upstreamBody)
    const [url, init] = fetchMock.mock.calls[0] as [string, any]
    expect(url).toBe('https://keel.test/v1/bundler/bsc')
    expect(init.headers.authorization).toBe('Bearer sk_wallet_test')
    expect(JSON.parse(init.body).method).toBe('eth_chainId')
  })

  it('显式链 /bundler/ethereum → 转发到该链路径', async () => {
    const fetchMock = vi.fn(async () => ({ ok: true, status: 200, text: async () => '{"jsonrpc":"2.0","id":1,"result":"0x1"}' }))
    vi.stubGlobal('fetch', fetchMock)
    await request(app()).post('/bundler/ethereum').send(rpcBody('eth_supportedEntryPoints'))
    expect(String(fetchMock.mock.calls[0][0])).toBe('https://keel.test/v1/bundler/ethereum')
  })

  it('不支持的链 → -32602（不触达上游）', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    const res = await request(app()).post('/bundler/oxachain').send(rpcBody('eth_chainId'))
    expect(res.status).toBe(200)
    expect(res.body.error.code).toBe(-32602)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('非白名单方法 → -32601（避免成为任意 RPC 通道）', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    const res = await request(app()).post('/bundler/bsc').send(rpcBody('eth_getBalance'))
    expect(res.body.error.code).toBe(-32601)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('余额不足（HTTP 200 + error.data.httpStatus=402）原样透传，不吞掉语义', async () => {
    const upstream = {
      jsonrpc: '2.0',
      id: 1,
      error: { code: -32500, message: 'insufficient balance', data: { code: 'INSUFFICIENT_BALANCE', httpStatus: 402 } },
    }
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, text: async () => JSON.stringify(upstream) })))
    const res = await request(app()).post('/bundler/bsc').send(rpcBody('eth_sendUserOperation'))
    expect(res.status).toBe(200)
    expect(res.body.error.data.httpStatus).toBe(402)
  })
})
