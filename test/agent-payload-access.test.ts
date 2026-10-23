// Actora Gateway — 订阅门控解密单测（P5.1 / B1 机密执行交付段）
// 覆盖：订阅者/owner 可解 → 明文一致；未订阅 403 且不触发任何读取；
//       缺托管密钥 / 缺链上密文引用 / 密钥不匹配 → 对应失败码；
//       路由层：401 / 400 / no-store / 响应不泄漏私钥。
// 加解密走 @actora/sdk 真实实现（不做 mock），确保闭环真的能解出明文。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import express from 'express'
import request from 'supertest'
import { generateAesKey, generateKeyPair, eciesEncrypt, encryptPayload } from '@actora/sdk'

const queryMock = vi.hoisted(() => vi.fn())
const accessMock = vi.hoisted(() => vi.fn())
const attrsMock = vi.hoisted(() => vi.fn())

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
  resolveAccessSubject: (wallet: string, kind?: string, endUserId?: string) =>
    kind === 'partner' && endUserId ? endUserId.toLowerCase() : wallet,
}))

vi.mock('../src/services/chain-data-reader', () => ({
  chainDataReader: { getAgentAttributes: attrsMock },
  log: { info: () => {}, warn: () => {}, error: () => {} },
}))

vi.mock('../src/services/chain-config', () => ({
  CHAINS: { sepolia: {}, bsc: {}, ethereum: {}, base: {} },
}))

import { sealPrivateKey } from '../src/lib/payload-key-crypto'
import { decryptAgentPayload, PayloadAccessError } from '../src/services/agent-payload-access'
import agentPayloadKeysRouter from '../src/routes/agent-payload-keys'

const AGENT_ID = 7
const KEY_ID = '11111111-1111-4111-8111-111111111111'
const SUBSCRIBER = `0x${'ab'.repeat(20)}`
const TENANT = { walletAddress: SUBSCRIBER, kind: 'user' } as any

const PRIVATE_PAYLOAD = {
  prompt: 'You are a confidential agent.',
  skills: [{ name: 'search', description: 'web search' }],
  mcp: [{ name: 'fetch' }],
}

let keyPair: { privateKey: string; publicKey: string }
let eciesEncryptedKey: string
let encrypted: ReturnType<typeof encryptPayload>
let sealedKey: string

beforeEach(() => {
  keyPair = generateKeyPair()
  const aesKey = generateAesKey()
  eciesEncryptedKey = eciesEncrypt(aesKey, keyPair.publicKey)
  encrypted = encryptPayload(PRIVATE_PAYLOAD, aesKey)
  sealedKey = sealPrivateKey(keyPair.privateKey).ciphertext

  accessMock.mockResolvedValue({ chain: 'bsc', granted: true })
  attrsMock.mockResolvedValue({
    encryptedPayloadCid: 'bafyencrypted',
    eciesEncryptedKey,
    payload_key_id: KEY_ID,
  })
  queryMock.mockResolvedValue({ rows: [{ key_id: KEY_ID, private_key_ct: sealedKey }] })

  vi.stubGlobal(
    'fetch',
    vi.fn(async () => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ encrypted_data: encrypted.data, metadata: {}, schema_version: 'actora/v2' }),
    })),
  )
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

describe('decryptAgentPayload', () => {
  it('订阅者 → 解出与原文一致的明文', async () => {
    const out = await decryptAgentPayload({ agentId: AGENT_ID, subscriber: SUBSCRIBER })

    expect(out.agentId).toBe(AGENT_ID)
    expect(out.chain).toBe('bsc')
    expect(out.keyId).toBe(KEY_ID)
    expect(out.payload).toEqual(PRIVATE_PAYLOAD)
    // 取密文走的是 IPFS 网关，且 CID 来自链上属性
    expect(fetch).toHaveBeenCalledWith(
      'https://ipfs.test/ipfs/bafyencrypted',
      expect.objectContaining({ signal: expect.anything() }),
    )
  })

  it('优先使用链上 payload_key_id 绑定的密钥', async () => {
    await decryptAgentPayload({ agentId: AGENT_ID, subscriber: SUBSCRIBER })

    const [sql, params] = queryMock.mock.calls[0] as [string, unknown[]]
    expect(sql).toContain('WHERE key_id = $1')
    expect(params).toEqual([KEY_ID, AGENT_ID, 'bsc'])
  })

  it('链上无 payload_key_id 时回退到该 agent 最新密钥', async () => {
    attrsMock.mockResolvedValue({ encryptedPayloadCid: 'bafyencrypted', eciesEncryptedKey })
    await decryptAgentPayload({ agentId: AGENT_ID, subscriber: SUBSCRIBER })

    const [sql, params] = queryMock.mock.calls[0] as [string, unknown[]]
    expect(sql).toContain('ORDER BY created_at DESC')
    expect(params).toEqual([AGENT_ID, 'bsc'])
  })

  it('链上元数据读取失败 → 视为缺少密文引用（409）', async () => {
    attrsMock.mockRejectedValue(new Error('rpc down'))
    await expect(decryptAgentPayload({ agentId: AGENT_ID, subscriber: SUBSCRIBER })).rejects.toMatchObject({
      status: 409,
      code: 'payload_refs_missing',
    })
  })

  it('未订阅 → 403，且不发生密钥查询 / 链上读取 / IPFS 拉取', async () => {
    accessMock.mockResolvedValue({ chain: 'bsc', granted: false })

    await expect(decryptAgentPayload({ agentId: AGENT_ID, subscriber: SUBSCRIBER })).rejects.toMatchObject({
      status: 403,
      code: 'subscription_required',
    })
    expect(queryMock).not.toHaveBeenCalled()
    expect(attrsMock).not.toHaveBeenCalled()
    expect(fetch).not.toHaveBeenCalled()
  })

  it('agent 未绑定托管密钥 → 409 no_hosted_key', async () => {
    queryMock.mockResolvedValue({ rows: [] })
    await expect(decryptAgentPayload({ agentId: AGENT_ID, subscriber: SUBSCRIBER })).rejects.toMatchObject({
      status: 409,
      code: 'no_hosted_key',
    })
    expect(fetch).not.toHaveBeenCalled()
  })

  it('链上缺少 encryptedPayloadCid / eciesEncryptedKey → 409', async () => {
    attrsMock.mockResolvedValue({})
    await expect(decryptAgentPayload({ agentId: AGENT_ID, subscriber: SUBSCRIBER })).rejects.toMatchObject({
      status: 409,
      code: 'payload_refs_missing',
    })
    expect(fetch).not.toHaveBeenCalled()
  })

  it('托管私钥与密文不匹配 → 422 decrypt_failed', async () => {
    const other = generateKeyPair()
    queryMock.mockResolvedValue({ rows: [{ key_id: KEY_ID, private_key_ct: sealPrivateKey(other.privateKey).ciphertext }] })

    await expect(decryptAgentPayload({ agentId: AGENT_ID, subscriber: SUBSCRIBER })).rejects.toMatchObject({
      status: 422,
      code: 'decrypt_failed',
    })
  })

  it('非正数 agentId → 400', async () => {
    await expect(decryptAgentPayload({ agentId: 0, subscriber: SUBSCRIBER })).rejects.toBeInstanceOf(PayloadAccessError)
  })
})

describe('POST /api/v1/agents/payload-keys/by-agent/:agentId/decrypt', () => {
  const buildApp = (withTenant = true) => {
    const app = express()
    app.use(express.json())
    if (withTenant) app.use((req, _res, next) => { (req as any).tenant = TENANT; next() })
    app.use('/api/v1/agents/payload-keys', agentPayloadKeysRouter)
    return app
  }

  it('订阅者 → 200，返回明文且不泄漏私钥', async () => {
    const res = await request(buildApp()).post(`/api/v1/agents/payload-keys/by-agent/${AGENT_ID}/decrypt`).send({})

    expect(res.status).toBe(200)
    expect(res.headers['cache-control']).toBe('no-store')
    expect(res.body).toMatchObject({ agentId: AGENT_ID, chain: 'bsc', keyId: KEY_ID, payload: PRIVATE_PAYLOAD })
    expect(JSON.stringify(res.body)).not.toContain(keyPair.privateKey.replace(/^0x/, ''))
    expect(res.body).not.toHaveProperty('privateKey')
  })

  it('未认证 → 401', async () => {
    const res = await request(buildApp(false)).post(`/api/v1/agents/payload-keys/by-agent/${AGENT_ID}/decrypt`).send({})
    expect(res.status).toBe(401)
  })

  it('未订阅 → 403 + subscription_required', async () => {
    accessMock.mockResolvedValue({ chain: 'bsc', granted: false })
    const res = await request(buildApp()).post(`/api/v1/agents/payload-keys/by-agent/${AGENT_ID}/decrypt`).send({})

    expect(res.status).toBe(403)
    expect(res.body.code).toBe('subscription_required')
  })

  it('未知链 → 400', async () => {
    const res = await request(buildApp())
      .post(`/api/v1/agents/payload-keys/by-agent/${AGENT_ID}/decrypt`)
      .send({ chain: 'solana' })

    expect(res.status).toBe(400)
  })

  it('非法 agentId → 400', async () => {
    const res = await request(buildApp()).post('/api/v1/agents/payload-keys/by-agent/abc/decrypt').send({})
    expect(res.status).toBe(400)
  })
})
