// ---------------------------------------------------------------------------
// Actora Gateway — 加密 runtime 收口（077）
// ---------------------------------------------------------------------------
// 覆盖：
//   · 撤销授权后解密 → 409 authorization_revoked（而非 no_hosted_key）；
//   · runtime='self' → 409 self_runtime_not_supported，且不拉取 IPFS 密文；
//   · 默认 runtime（未声明）→ 不受影响；
//   · 撤销路由：401 / 400 / 404 / 200（清空密文 + 记 revoked_by）；
//   · 导出 / 取公钥只认未撤销的密钥。
// ---------------------------------------------------------------------------
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import express from 'express'
import request from 'supertest'

const queryMock = vi.hoisted(() => vi.fn())
const accessMock = vi.hoisted(() => vi.fn())
const attrsMock = vi.hoisted(() => vi.fn())
const specMock = vi.hoisted(() => vi.fn())

vi.mock('../src/lib/db', () => ({ getPool: () => ({ query: queryMock }) }))

vi.mock('../src/config', () => ({
  config: {
    ipfsGateway: 'https://ipfs.test',
    payloadKeyKek: 'test-kek',
    payloadKeyKekId: 'v1',
    payloadKeyKekPrevious: '',
  },
}))

vi.mock('../src/services/agent-access', () => ({
  resolveAgentAccess: accessMock,
  resolveAccessSubject: (wallet: string) => wallet,
}))

vi.mock('../src/services/agent-spec', () => ({ getAgentSpec: specMock }))

vi.mock('../src/services/chain-data-reader', () => ({
  chainDataReader: { getAgentAttributes: attrsMock },
  log: { info: () => {}, warn: () => {}, error: () => {} },
}))

vi.mock('../src/services/chain-config', () => ({
  CHAINS: { bsc: {}, ethereum: {}, base: {} },
}))

import { decryptAgentPayload } from '../src/services/agent-payload-access'
import agentPayloadKeysRouter from '../src/routes/agent-payload-keys'

const AGENT_ID = 7
const KEY_ID = '11111111-1111-4111-8111-111111111111'
const OWNER = `0x${'ab'.repeat(20)}`
const TENANT = { walletAddress: OWNER, kind: 'user' } as any

beforeEach(() => {
  queryMock.mockReset()
  accessMock.mockReset()
  attrsMock.mockReset()
  specMock.mockReset()

  accessMock.mockResolvedValue({ chain: 'bsc', granted: true })
  attrsMock.mockResolvedValue({
    encryptedPayloadCid: 'bafyencrypted',
    eciesEncryptedKey: 'ecies-key',
    payload_key_id: KEY_ID,
  })
  specMock.mockResolvedValue({ card: {} })
  queryMock.mockResolvedValue({ rows: [{ key_id: KEY_ID, private_key_ct: 'sealed' }] })

  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200, text: async () => '{}' })))
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('decryptAgentPayload — 撤销与 self runtime', () => {
  it('密钥已撤销 → 409 authorization_revoked', async () => {
    queryMock
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ revoked_at: '2026-10-30T00:00:00.000Z' }] })

    await expect(decryptAgentPayload({ agentId: AGENT_ID, subscriber: OWNER })).rejects.toMatchObject({
      status: 409,
      code: 'authorization_revoked',
    })
    expect(fetch).not.toHaveBeenCalled()
  })

  it('从未托管（无撤销记录）仍为 no_hosted_key', async () => {
    queryMock.mockResolvedValueOnce({ rows: [] }).mockResolvedValueOnce({ rows: [] })

    await expect(decryptAgentPayload({ agentId: AGENT_ID, subscriber: OWNER })).rejects.toMatchObject({
      status: 409,
      code: 'no_hosted_key',
    })
  })

  it('runtime=self → 409 self_runtime_not_supported，且不拉取密文', async () => {
    specMock.mockResolvedValue({ card: { runtime: 'self' } })

    await expect(decryptAgentPayload({ agentId: AGENT_ID, subscriber: OWNER })).rejects.toMatchObject({
      status: 409,
      code: 'self_runtime_not_supported',
    })
    expect(fetch).not.toHaveBeenCalled()
  })

  it('未声明 runtime（platform）不受 self 规则影响', async () => {
    // 走到解密阶段才会失败（密文非真实 JSON），关键是没有被 self 规则拦下。
    await expect(decryptAgentPayload({ agentId: AGENT_ID, subscriber: OWNER })).rejects.toMatchObject({
      status: 422,
    })
    expect(fetch).toHaveBeenCalled()
  })
})

describe('POST /by-agent/:agentId/revoke', () => {
  const buildApp = (withTenant = true) => {
    const app = express()
    app.use(express.json())
    if (withTenant) app.use((req, _res, next) => { (req as any).tenant = TENANT; next() })
    app.use('/api/v1/agents/payload-keys', agentPayloadKeysRouter)
    return app
  }

  it('未认证 → 401，不写库', async () => {
    const res = await request(buildApp(false)).post(`/api/v1/agents/payload-keys/by-agent/${AGENT_ID}/revoke`)
    expect(res.status).toBe(401)
    expect(queryMock).not.toHaveBeenCalled()
  })

  it('非法 agentId → 400', async () => {
    const res = await request(buildApp()).post('/api/v1/agents/payload-keys/by-agent/abc/revoke')
    expect(res.status).toBe(400)
  })

  it('没有有效密钥 → 404', async () => {
    queryMock.mockResolvedValue({ rows: [] })
    const res = await request(buildApp()).post(`/api/v1/agents/payload-keys/by-agent/${AGENT_ID}/revoke`)
    expect(res.status).toBe(404)
  })

  it('撤销成功：清空密文、记录撤销人与时间', async () => {
    queryMock.mockResolvedValue({ rows: [{ key_id: KEY_ID }] })
    const res = await request(buildApp()).post(`/api/v1/agents/payload-keys/by-agent/${AGENT_ID}/revoke`)

    expect(res.status).toBe(200)
    expect(res.body).toEqual({ ok: true, revoked: 1, keyIds: [KEY_ID] })

    const [sql, params] = queryMock.mock.calls[0] as [string, unknown[]]
    expect(sql).toContain('UPDATE agent_payload_keys')
    expect(sql).toContain("private_key_ct = ''")
    expect(sql).toContain('revoked_at = NOW()')
    expect(sql).toContain('revoked_at IS NULL')
    expect(params).toEqual([AGENT_ID, OWNER])
  })

  it('可按 chain 收窄', async () => {
    queryMock.mockResolvedValue({ rows: [{ key_id: KEY_ID }] })
    await request(buildApp()).post(`/api/v1/agents/payload-keys/by-agent/${AGENT_ID}/revoke?chain=bsc`)

    const [sql, params] = queryMock.mock.calls[0] as [string, unknown[]]
    expect(sql).toContain('AND chain = $3')
    expect(params).toEqual([AGENT_ID, OWNER, 'bsc'])
  })
})

describe('导出 / 取公钥只认未撤销密钥', () => {
  const buildApp = () => {
    const app = express()
    app.use(express.json())
    app.use((req, _res, next) => { (req as any).tenant = TENANT; next() })
    app.use('/api/v1/agents/payload-keys', agentPayloadKeysRouter)
    return app
  }

  it('export 查询过滤 revoked_at IS NULL', async () => {
    queryMock.mockResolvedValue({ rows: [] })
    const res = await request(buildApp()).post(`/api/v1/agents/payload-keys/by-agent/${AGENT_ID}/export`)

    expect(res.status).toBe(404)
    const [sql] = queryMock.mock.calls[0] as [string, unknown[]]
    expect(sql).toContain('revoked_at IS NULL')
    expect(sql).toContain("private_key_ct <> ''")
  })

  it('by-agent 公钥查询过滤 revoked_at IS NULL', async () => {
    queryMock.mockResolvedValue({ rows: [] })
    const res = await request(buildApp()).get(`/api/v1/agents/payload-keys/by-agent/${AGENT_ID}`)

    expect(res.status).toBe(404)
    const [sql] = queryMock.mock.calls[0] as [string, unknown[]]
    expect(sql).toContain('revoked_at IS NULL')
  })
})
