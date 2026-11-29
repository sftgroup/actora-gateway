// ---------------------------------------------------------------------------
// Actora Gateway — P3 SIWE-lite 登录消息（双格式兼容）单测
// ---------------------------------------------------------------------------
// - challenge 同时返回旧格式 `challenge` 与 SIWE-lite `message`；
// - 带 X-Auth-Version: 2 → 用 SIWE 消息验签；
// - 不带版本头 → 仍旧用旧格式 `actora:auth:<ts>:<nonce>` 验签（兼容期）；
// - 未在白名单内的 ?origin= 直接 400。
// ---------------------------------------------------------------------------
import { describe, it, expect, vi, beforeEach } from 'vitest'

const queryMock = vi.hoisted(() => vi.fn())
const cfg = vi.hoisted(() => ({
  jwtSecret: 'test-secret',
  sessionTtlSec: 3600,
  siweOrigins: [] as string[],
  siweFallbackOrigin: 'http://localhost:3000',
}))
const { WALLET, verifyMessageMock } = vi.hoisted(() => ({
  WALLET: '0x1234567890abcdef1234567890abcdef12345678',
  verifyMessageMock: vi.fn(() => '0x1234567890abcdef1234567890abcdef12345678'),
}))

vi.mock('../src/lib/db', () => ({
  getPool: () => ({ query: queryMock }),
}))

vi.mock('../src/middleware/rate-limiter', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../src/middleware/rate-limiter')>()
  return { ...mod, getRedis: vi.fn(() => null) }
})

vi.mock('../src/config', () => ({ config: cfg }))

vi.mock('ethers', () => ({
  ethers: { verifyMessage: verifyMessageMock },
}))

import { getChallenge, verifyChallenge } from '../src/middleware/auth'
import { parseSiweMessage } from '@actora/sdk/auth'

function makeRes(): any {
  const res: any = { json: vi.fn(), status: vi.fn() }
  res.status.mockReturnValue(res)
  return res
}

function makeReq(over: any = {}): any {
  return { headers: {}, query: {}, body: {}, params: {}, ...over }
}

async function obtainChallenge(extraQuery: Record<string, string> = {}, origin = 'http://localhost:3000') {
  const req = makeReq({ query: { address: WALLET, origin, ...extraQuery }, headers: { origin } })
  const res = makeRes()
  await getChallenge(req, res)
  return { body: res.json.mock.calls[0]?.[0], res }
}

async function verify(challengeBody: any, headers: Record<string, string> = {}) {
  // Node/Express 会把请求头名归一化为小写，这里保持一致。
  const normalized = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]))
  const req = makeReq({
    headers: normalized,
    body: { wallet_address: WALLET, signature: '0xsig', nonce: challengeBody.nonce, timestamp: challengeBody.timestamp },
  })
  const res = makeRes()
  await verifyChallenge(req, res)
  return res
}

beforeEach(() => {
  queryMock.mockReset()
  queryMock.mockImplementation((sql: string) => {
    if (sql.startsWith('INSERT INTO tenants')) return Promise.resolve({ rows: [{ id: 't-1' }] })
    return Promise.resolve({ rows: [] })
  })
  verifyMessageMock.mockClear()
  cfg.siweOrigins = []
  cfg.siweFallbackOrigin = 'http://localhost:3000'
})

describe('getChallenge — SIWE-lite 消息', () => {
  it('同时返回旧格式 challenge 与 SIWE-lite message（无 Chain ID）', async () => {
    const { body } = await obtainChallenge()

    expect(body.challenge).toMatch(/^actora:auth:\d+:[0-9a-f]{32}$/)
    expect(body.version).toBe(2)
    expect(body.domain).toBe('localhost:3000')
    expect(body.uri).toBe('http://localhost:3000')

    const parsed = parseSiweMessage(body.message)
    expect(parsed).toMatchObject({
      domain: 'localhost:3000',
      address: WALLET,
      uri: 'http://localhost:3000',
      nonce: body.nonce,
      version: '1',
    })
    expect(body.message).not.toContain('Chain ID')
  })

  it('?origin= 不在白名单 → 400', async () => {
    cfg.siweOrigins = ['https://app.actora.ai']
    const { body, res } = await obtainChallenge({}, 'https://evil.example')
    expect(res.status).toHaveBeenCalledWith(400)
    expect(body).toEqual({ error: 'Origin not allowed' })
  })

  it('白名单内的 origin → 消息域随之变化', async () => {
    cfg.siweOrigins = ['https://app.actora.ai']
    const { body, res } = await obtainChallenge({}, 'https://app.actora.ai')
    expect(res.status).not.toHaveBeenCalled()
    expect(body.domain).toBe('app.actora.ai')
    expect(parseSiweMessage(body.message)?.uri).toBe('https://app.actora.ai')
  })
})

describe('verifyChallenge — 双格式', () => {
  it('X-Auth-Version: 2 → 用 SIWE 消息验签', async () => {
    const { body } = await obtainChallenge()
    const res = await verify(body, { 'x-auth-version': '2' })

    expect(res.status).not.toHaveBeenCalled()
    const signed = verifyMessageMock.mock.calls[0]![0] as string
    expect(signed).toBe(body.message)
    expect(parseSiweMessage(signed)?.nonce).toBe(body.nonce)
  })

  it('无版本头 → 仍旧用旧格式验签（兼容期）', async () => {
    const { body } = await obtainChallenge()
    const res = await verify(body)

    expect(res.status).not.toHaveBeenCalled()
    expect(verifyMessageMock).toHaveBeenCalledWith(body.challenge, '0xsig')
    expect(verifyMessageMock).not.toHaveBeenCalledWith(body.message, '0xsig')
  })

  it('请求头大小写不敏感', async () => {
    const { body } = await obtainChallenge()
    const res = await verify(body, { 'X-Auth-Version': '2' })
    expect(res.status).not.toHaveBeenCalled()
    expect(verifyMessageMock.mock.calls[0]![0]).toBe(body.message)
  })
})
