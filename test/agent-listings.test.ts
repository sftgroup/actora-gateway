// Actora Gateway — Agent Listing API 单测（P2.3）
// 覆盖：未认领 403 / 未重绑 409 / 探活失败 422 且 retry_after=+24h /
//       探活成功 live / 失败后 24h 内重试 429 / 下架成功。
// DB、链读、探活全部 mock，无真实网络。
import { describe, it, expect, beforeEach, vi } from 'vitest'
import express from 'express'
import request from 'supertest'

const queryMock = vi.hoisted(() => vi.fn())
const readAgentOwnerMock = vi.hoisted(() => vi.fn())
const readAgentWalletMock = vi.hoisted(() => vi.fn())
const probeMock = vi.hoisted(() => vi.fn())
const safetyMock = vi.hoisted(() => vi.fn())

vi.mock('../src/lib/db', () => ({
  getPool: () => ({ query: queryMock }),
}))

vi.mock('../src/services/agent-chain', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/services/agent-chain')>()
  return { ...actual, readAgentOwner: readAgentOwnerMock, readAgentWallet: readAgentWalletMock }
})

vi.mock('../src/services/agent-listing-probe', () => ({
  probeListing: probeMock,
  checkEndpointSafety: safetyMock,
}))

import listingsRouter from '../src/routes/agent-listings'

const OWNER = '0x70997970C51812dc3A010C7d01b50e0d17dc79C8'
const OTHER = '0x1111111111111111111111111111111111111111'
const ENDPOINT = 'https://agent.example.com/.well-known/agent.json'

let tenant: Record<string, unknown> | null = { id: 'tenant-1', walletAddress: OWNER }

const app = express()
app.use(express.json())
app.use((req, _res, next) => {
  if (tenant) (req as any).tenant = tenant
  next()
})
app.use('/api/v1/agent-listings', listingsRouter)

const probeOk = {
  ok: true,
  protocol: 'a2a' as const,
  latencyMs: 12,
  attempts: 1,
  details: { name: 'demo', url: ENDPOINT },
}
const probeFail = {
  ok: false,
  protocol: 'a2a' as const,
  latencyMs: 9000,
  attempts: 3,
  error: 'TIMEOUT',
}

interface QueryOptions {
  source?: string | null
  existing?: Record<string, unknown> | null
  insertRow?: Record<string, unknown> | null
  updateRowCount?: number
}

/** 按 SQL 分发 PUT 路径所需的四类查询。 */
function setupQuery(opts: QueryOptions = {}) {
  const source = opts.source === undefined ? 'claimed' : opts.source
  queryMock.mockImplementation(async (sql: string, params: unknown[]) => {
    const s = String(sql)
    if (s.includes('SELECT source FROM platform_agents')) {
      return { rows: source ? [{ source }] : [], rowCount: source ? 1 : 0 }
    }
    if (s.includes('SELECT status, retry_after FROM agent_listings')) {
      return { rows: opts.existing ? [opts.existing] : [], rowCount: opts.existing ? 1 : 0 }
    }
    if (s.includes('INSERT INTO agent_listings')) {
      const row = opts.insertRow ?? {
        chain: params[0],
        agent_id: params[1],
        status: params[8],
        endpoint: params[2],
        retry_after: params[10],
      }
      return { rows: [row], rowCount: 1 }
    }
    if (s.includes('UPDATE agent_listings')) {
      return { rows: [], rowCount: opts.updateRowCount ?? 1 }
    }
    return { rows: [], rowCount: 0 }
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  queryMock.mockReset()
  readAgentOwnerMock.mockReset()
  readAgentWalletMock.mockReset()
  probeMock.mockReset()
  safetyMock.mockReset()

  tenant = { id: 'tenant-1', walletAddress: OWNER }
  queryMock.mockResolvedValue({ rows: [], rowCount: 1 })
  readAgentOwnerMock.mockResolvedValue(OWNER)
  readAgentWalletMock.mockResolvedValue(OWNER)
  safetyMock.mockReturnValue(null)
  probeMock.mockResolvedValue(probeOk)
})

describe('PUT /api/v1/agent-listings/:chain/:agentId', () => {
  it('未认领（source=platform）→ 403 NOT_CLAIMED', async () => {
    setupQuery({ source: 'platform' })

    const res = await request(app)
      .put('/api/v1/agent-listings/bsc/7')
      .send({ endpoint: ENDPOINT })

    expect(res.status).toBe(403)
    expect(res.body.error).toBe('NOT_CLAIMED')
    expect(probeMock).not.toHaveBeenCalled()
  })

  it('登录态无钱包 → 403 NO_WALLET', async () => {
    tenant = { id: 'tenant-1' }
    setupQuery()

    const res = await request(app)
      .put('/api/v1/agent-listings/bsc/7')
      .send({ endpoint: ENDPOINT })

    expect(res.status).toBe(403)
    expect(res.body.error).toBe('NO_WALLET')
  })

  it('agentWallet 未绑定 owner → 409 WALLET_NOT_BOUND', async () => {
    setupQuery()
    readAgentWalletMock.mockResolvedValue(OTHER)

    const res = await request(app)
      .put('/api/v1/agent-listings/bsc/7')
      .send({ endpoint: ENDPOINT })

    expect(res.status).toBe(409)
    expect(res.body.error).toBe('WALLET_NOT_BOUND')
    expect(probeMock).not.toHaveBeenCalled()
  })

  it('探活失败 → 422 PROBE_FAILED 且 retry_after ≈ 24h', async () => {
    setupQuery()
    probeMock.mockResolvedValue(probeFail)
    const before = Date.now()

    const res = await request(app)
      .put('/api/v1/agent-listings/bsc/7')
      .send({ endpoint: ENDPOINT, protocol: 'a2a', tags: ['defi'], pricingType: 'free' })

    expect(res.status).toBe(422)
    expect(res.body.error).toBe('PROBE_FAILED')
    expect(res.body.probe).toMatchObject({ ok: false, attempts: 3 })

    const retryAt = new Date(res.body.retryAfter).getTime()
    expect(retryAt).toBeGreaterThanOrEqual(before + 24 * 3600 * 1000 - 5000)
    expect(retryAt).toBeLessThanOrEqual(Date.now() + 24 * 3600 * 1000 + 5000)

    const insert = queryMock.mock.calls.find(([sql]) =>
      String(sql).includes('INSERT INTO agent_listings'),
    )
    const params = insert![1] as unknown[]
    expect(params[8]).toBe('failed')
    expect(params[10]).toBeInstanceOf(Date)
    expect((params[10] as Date).getTime()).toBeGreaterThanOrEqual(before + 24 * 3600 * 1000 - 5000)
  })

  it('探活成功 → status=live、retry_after=NULL', async () => {
    setupQuery({
      insertRow: { chain: 'bsc', agent_id: 7, status: 'live', endpoint: ENDPOINT, retry_after: null },
    })

    const res = await request(app)
      .put('/api/v1/agent-listings/bsc/7')
      .send({
        endpoint: ENDPOINT,
        protocol: 'a2a',
        tags: ['defi', 'swap'],
        pricingType: 'subscription',
        priceWei: '1000000000000000',
        visibility: 'public',
      })

    expect(res.status).toBe(200)
    expect(res.body.ok).toBe(true)
    expect(res.body.listing.status).toBe('live')

    const insert = queryMock.mock.calls.find(([sql]) =>
      String(sql).includes('INSERT INTO agent_listings'),
    )
    const params = insert![1] as unknown[]
    expect(params[8]).toBe('live')
    expect(params[10]).toBeNull()
    expect(params[8]).not.toBe('failed')
  })

  it('失败后 24h 内重试 → 429 RETRY_TOO_SOON', async () => {
    const retryAfter = new Date(Date.now() + 60 * 60 * 1000).toISOString()
    setupQuery({ existing: { status: 'failed', retry_after: retryAfter } })

    const res = await request(app)
      .put('/api/v1/agent-listings/bsc/7')
      .send({ endpoint: ENDPOINT })

    expect(res.status).toBe(429)
    expect(res.body.error).toBe('RETRY_TOO_SOON')
    expect(res.body.retryAfter).toBe(retryAfter)
    expect(probeMock).not.toHaveBeenCalled()
  })

  it('非法 endpoint（http:// 非 localhost）→ 400 INVALID_LISTING', async () => {
    safetyMock.mockReturnValue('endpoint 必须使用 https://（http://localhost 仅供本地测试）')
    setupQuery()

    const res = await request(app)
      .put('/api/v1/agent-listings/bsc/7')
      .send({ endpoint: 'http://evil.example.com/card' })

    expect(res.status).toBe(400)
    expect(res.body.error).toBe('INVALID_LISTING')
  })
})

describe('DELETE /api/v1/agent-listings/:chain/:agentId', () => {
  it('owner 下架成功 → status=delisted', async () => {
    setupQuery({ updateRowCount: 1 })

    const res = await request(app).delete('/api/v1/agent-listings/bsc/7')

    expect(res.status).toBe(200)
    expect(res.body.ok).toBe(true)
    const update = queryMock.mock.calls.find(([sql]) =>
      String(sql).includes("status = 'delisted'"),
    )
    expect(update).toBeTruthy()
  })

  it('非 owner 下架 → 403 NOT_OWNER', async () => {
    setupQuery()
    readAgentOwnerMock.mockResolvedValue(OTHER)

    const res = await request(app).delete('/api/v1/agent-listings/bsc/7')

    expect(res.status).toBe(403)
    expect(res.body.error).toBe('NOT_OWNER')
  })
})

describe('GET /api/v1/agent-listings/:chain/:agentId', () => {
  it('公开读取上架状态', async () => {
    queryMock.mockResolvedValue({
      rows: [
        {
          chain: 'bsc',
          agent_id: 7,
          status: 'live',
          visibility: 'public',
          probe_result: probeOk,
          retry_after: null,
        },
      ],
      rowCount: 1,
    })

    const res = await request(app).get('/api/v1/agent-listings/bsc/7')

    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({ status: 'live', visibility: 'public', retry_after: null })
  })
})
