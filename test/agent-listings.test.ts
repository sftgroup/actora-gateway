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
const upsertEndpointMock = vi.hoisted(() => vi.fn())
const setEndpointStatusMock = vi.hoisted(() => vi.fn())
const listEndpointsMock = vi.hoisted(() => vi.fn())
const getSpecMock = vi.hoisted(() => vi.fn())
const declareTagsMock = vi.hoisted(() => vi.fn())
const delistOthersMock = vi.hoisted(() => vi.fn())

vi.mock('../src/lib/db', () => ({
  getPool: () => ({ query: queryMock }),
}))

// 064 / 067：端点与描述快照走共用底座，单测只校验调用，不碰真实表。
vi.mock('../src/services/agent-spec', () => ({
  upsertAgentEndpoint: upsertEndpointMock,
  setAgentEndpointStatus: setEndpointStatusMock,
  listAgentEndpoints: listEndpointsMock,
  getAgentSpec: getSpecMock,
  declareAgentSpecTags: declareTagsMock,
  delistOtherAgentEndpoints: delistOthersMock,
}))

vi.mock('../src/services/agent-chain', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/services/agent-chain')>()
  return { ...actual, readAgentOwner: readAgentOwnerMock, readAgentWallet: readAgentWalletMock }
})

vi.mock('../src/services/agent-listing-probe', () => ({
  probeListing: probeMock,
}))

vi.mock('../src/shared/url-safety', () => ({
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
  listing?: Record<string, unknown> | null
  /** 中心化 Agent 归属行；传 null 表示不存在。缺省 = 存在且属于 OWNER、已启用。 */
  central?: { owner?: string; is_active?: boolean } | null
}

/** 按 SQL 分发 PUT / DELETE / GET 路径所需的查询（068 后 listing 只剩可见性与定价）。 */
function setupQuery(opts: QueryOptions = {}) {
  const source = opts.source === undefined ? 'claimed' : opts.source
  const listingExists = opts.listing !== undefined ? opts.listing !== null : true
  queryMock.mockImplementation(async (sql: string, params: unknown[]) => {
    const s = String(sql)
    if (s.includes('SELECT source FROM platform_agents')) {
      return { rows: source ? [{ source }] : [], rowCount: source ? 1 : 0 }
    }
    if (s.includes('FROM agents') && s.includes("source = 'central'")) {
      const central = opts.central === undefined ? { owner: OWNER, is_active: true } : opts.central
      return {
        rows: central ? [{ owner: central.owner ?? OWNER, is_active: central.is_active ?? true }] : [],
        rowCount: central ? 1 : 0,
      }
    }
    if (s.includes('INSERT INTO agent_listings')) {
      return {
        rows: [
          {
            chain: params[0],
            agent_id: params[1],
            visibility: params[2],
            pricing_type: params[3],
            price_usd_cents: params[4],
            price_wei: params[5],
            payment_link_url: params[6] ?? null,
            payment_webhook_secret: params[7] ?? null,
            created_at: 't1',
            updated_at: 't2',
          },
        ],
        rowCount: 1,
      }
    }
    if (s.includes('UPDATE agent_listings')) {
      if (!listingExists) return { rows: [], rowCount: 0 }
      return {
        rows: [
          {
            chain: params[0],
            agent_id: params[1],
            visibility: 'public',
            pricing_type: params[2],
            price_usd_cents: params[3],
            price_wei: null,
            payment_link_url: null,
            created_at: 't1',
            updated_at: 't2',
          },
        ],
        rowCount: 1,
      }
    }
    if (s.includes('FROM agent_listings')) {
      const row = opts.listing ?? {
        chain: params[0],
        agent_id: params[1],
        visibility: 'public',
        pricing_type: null,
        price_usd_cents: null,
        price_wei: null,
        created_at: 't1',
        updated_at: 't2',
      }
      return { rows: listingExists ? [row] : [], rowCount: listingExists ? 1 : 0 }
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
  upsertEndpointMock.mockReset()
  setEndpointStatusMock.mockReset()
  listEndpointsMock.mockReset()
  getSpecMock.mockReset()
  declareTagsMock.mockReset()
  delistOthersMock.mockReset()

  tenant = { id: 'tenant-1', walletAddress: OWNER }
  queryMock.mockResolvedValue({ rows: [], rowCount: 1 })
  readAgentOwnerMock.mockResolvedValue(OWNER)
  readAgentWalletMock.mockResolvedValue(OWNER)
  safetyMock.mockReturnValue(null)
  probeMock.mockResolvedValue(probeOk)
  upsertEndpointMock.mockResolvedValue({})
  setEndpointStatusMock.mockResolvedValue(1)
  listEndpointsMock.mockResolvedValue([])
  getSpecMock.mockResolvedValue(null)
  declareTagsMock.mockResolvedValue(null)
  delistOthersMock.mockResolvedValue(0)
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

    // 068：探活失败也要落端点（保留失败原因与 24h 冷却）。
    expect(upsertEndpointMock).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'failed', retryAfter: expect.any(Date) }),
    )
    // 068：listing 只写可见性与定价，不再有端点/探活列。
    const insert = queryMock.mock.calls.find(([sql]) =>
      String(sql).includes('INSERT INTO agent_listings'),
    )
    expect(String(insert![0])).not.toContain('status')
    // 082：新增 price_usd_cents（按次权威单价）；079：payment_link_url（BYO 收款链接）。
    // 083：payment_webhook_secret + 「是否提交密钥」标记（未提交不覆盖原值）。
    expect(insert![1]).toEqual(['bsc', 7, 'public', 'free', null, null, null, null, false])
  })

  it('探活成功 → 端点 live、tags 落为 declared', async () => {
    setupQuery()
    listEndpointsMock.mockResolvedValue([
      {
        id: 11,
        chain: 'bsc',
        agentId: 7,
        kind: 'a2a',
        url: ENDPOINT,
        protocolVersion: '',
        isPrimary: true,
        status: 'live',
        probeResult: probeOk,
        probedAt: 't3',
        retryAfter: null,
      },
    ])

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
    expect(insert![1]).toEqual([
      'bsc',
      7,
      'public',
      'subscription',
      null, // price_usd_cents：订阅价不走上架行
      '1000000000000000',
      null, // payment_link_url
      null, // payment_webhook_secret（本次未提交）
      false, // 未提交密钥 → 保留原值
    ])

    // 068：端点写入唯一事实源，状态与探活结果一并落库。
    expect(upsertEndpointMock).toHaveBeenCalledWith(
      expect.objectContaining({ chain: 'bsc', agentId: 7, kind: 'a2a', url: ENDPOINT, status: 'live' }),
    )
    expect(declareTagsMock).toHaveBeenCalledWith('bsc', 7, ['defi', 'swap'], OWNER.toLowerCase())
  })

  it('提交支付回调密钥 → 落库但响应只回显「已配置」', async () => {
    setupQuery()

    const res = await request(app)
      .put('/api/v1/agent-listings/bsc/7')
      .send({
        endpoint: ENDPOINT,
        protocol: 'a2a',
        pricingType: 'subscription',
        paymentLinkUrl: 'https://buy.stripe.com/test_123',
        paymentWebhookSecret: 'whsec_publisher_secret_123',
      })

    expect(res.status).toBe(200)
    expect(res.body.listing.payment_webhook_configured).toBe(true)
    expect(res.body.listing.payment_webhook_secret).toBeUndefined()

    const insert = queryMock.mock.calls.find(([sql]) =>
      String(sql).includes('INSERT INTO agent_listings'),
    )
    expect(insert![1][7]).toBe('whsec_publisher_secret_123')
    expect(insert![1][8]).toBe(true)
  })

  it('失败后 24h 内重试 → 429 RETRY_TOO_SOON（冷却看端点）', async () => {
    const retryAfter = new Date(Date.now() + 60 * 60 * 1000).toISOString()
    setupQuery()
    listEndpointsMock.mockResolvedValue([
      {
        id: 12,
        chain: 'bsc',
        agentId: 7,
        kind: 'a2a',
        url: ENDPOINT,
        protocolVersion: '',
        isPrimary: true,
        status: 'failed',
        probeResult: { ok: false },
        probedAt: null,
        retryAfter,
      },
    ])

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
  it('owner 下架成功 → 端点置 delisted', async () => {
    setupQuery()

    const res = await request(app).delete('/api/v1/agent-listings/bsc/7')

    expect(res.status).toBe(200)
    expect(res.body.ok).toBe(true)
    // 068：listing 不再有 status 列，下架只改端点。
    expect(setEndpointStatusMock).toHaveBeenCalledWith('bsc', 7, 'delisted')
    expect(
      queryMock.mock.calls.some(([sql]) => String(sql).includes('UPDATE agent_listings')),
    ).toBe(false)
  })

  it('无上架记录 → 404 LISTING_NOT_FOUND', async () => {
    setupQuery({ listing: null })

    const res = await request(app).delete('/api/v1/agent-listings/bsc/7')

    expect(res.status).toBe(404)
    expect(res.body.error).toBe('LISTING_NOT_FOUND')
    expect(setEndpointStatusMock).not.toHaveBeenCalled()
  })

  it('非 owner 下架 → 403 NOT_OWNER', async () => {
    setupQuery()
    readAgentOwnerMock.mockResolvedValue(OTHER)

    const res = await request(app).delete('/api/v1/agent-listings/bsc/7')

    expect(res.status).toBe(403)
    expect(res.body.error).toBe('NOT_OWNER')
  })
})

describe('中心化 Agent（chain=central，负 ID）', () => {
  it('平台托管（不填 endpoint）→ 不探活、状态 platform、旧端点下架', async () => {
    setupQuery()

    const res = await request(app)
      .put('/api/v1/agent-listings/central/-2')
      .send({ visibility: 'public', pricingType: 'subscription', priceWei: '1000000000000000000' })

    expect(res.status).toBe(200)
    expect(res.body.listing.status).toBe('platform')
    expect(probeMock).not.toHaveBeenCalled()
    expect(safetyMock).not.toHaveBeenCalled()
    expect(upsertEndpointMock).not.toHaveBeenCalled()
    // 没有外部端点 → 历史端点必须下架，市场不能继续调用旧地址。
    expect(setEndpointStatusMock).toHaveBeenCalledWith('central', -2, 'delisted')
    expect(readAgentOwnerMock).not.toHaveBeenCalled()
    expect(readAgentWalletMock).not.toHaveBeenCalled()

    const insert = queryMock.mock.calls.find(([sql]) =>
      String(sql).includes('INSERT INTO agent_listings'),
    )
    expect(insert![1]).toEqual(['central', -2, 'public', 'subscription', null, '1000000000000000000', null, null, false])
  })

  it('自托管（填 endpoint）→ 仍强制探活', async () => {
    setupQuery()

    const res = await request(app)
      .put('/api/v1/agent-listings/central/-2')
      .send({ endpoint: ENDPOINT, protocol: 'a2a' })

    expect(res.status).toBe(200)
    expect(probeMock).toHaveBeenCalledWith(ENDPOINT, 'a2a')
    expect(upsertEndpointMock).toHaveBeenCalledWith(
      expect.objectContaining({ chain: 'central', agentId: -2, status: 'live' }),
    )
  })

  it('归属与登录钱包不一致 → 403 NOT_OWNER', async () => {
    setupQuery({ central: { owner: OTHER } })

    const res = await request(app)
      .put('/api/v1/agent-listings/central/-2')
      .send({ visibility: 'public' })

    expect(res.status).toBe(403)
    expect(res.body.error).toBe('NOT_OWNER')
  })

  it('Agent 已停用 → 409 AGENT_INACTIVE', async () => {
    setupQuery({ central: { is_active: false } })

    const res = await request(app)
      .put('/api/v1/agent-listings/central/-2')
      .send({ visibility: 'public' })

    expect(res.status).toBe(409)
    expect(res.body.error).toBe('AGENT_INACTIVE')
  })

  it('正数 ID 走中心化 → 400 INVALID_AGENT_ID', async () => {
    const res = await request(app)
      .put('/api/v1/agent-listings/central/2')
      .send({ visibility: 'public' })

    expect(res.status).toBe(400)
    expect(res.body.error).toBe('INVALID_AGENT_ID')
  })
})

describe('PUT /api/v1/agent-listings/:chain/:agentId/pricing（只改价）', () => {
  it('按次定价写入成功（美元美分）→ 不探活、不写端点、不改标签', async () => {
    setupQuery()

    const res = await request(app)
      .put('/api/v1/agent-listings/bsc/7/pricing')
      .send({ pricingType: 'per_call', priceUsdCents: 5000 })

    expect(res.status).toBe(200)
    expect(res.body.ok).toBe(true)
    expect(res.body.listing.pricing_type).toBe('per_call')
    expect(res.body.listing.price_usd_cents).toBe(5000)
    // 历史列不再参与计费。
    expect(res.body.listing.price_wei).toBeNull()

    const update = queryMock.mock.calls.find(([sql]) => String(sql).includes('UPDATE agent_listings'))
    expect(update![1]).toEqual(['bsc', 7, 'per_call', 5000])
    expect(probeMock).not.toHaveBeenCalled()
    expect(upsertEndpointMock).not.toHaveBeenCalled()
    expect(declareTagsMock).not.toHaveBeenCalled()
  })

  it('中心化 Agent 也可以单独按次定价（chain=central）', async () => {
    setupQuery()

    const res = await request(app)
      .put('/api/v1/agent-listings/central/-2/pricing')
      .send({ pricingType: 'per_call', priceUsdCents: 300 })

    expect(res.status).toBe(200)
    expect(res.body.listing.price_usd_cents).toBe(300)

    const update = queryMock.mock.calls.find(([sql]) => String(sql).includes('UPDATE agent_listings'))
    expect(update![1]).toEqual(['central', -2, 'per_call', 300])
  })

  it('按次但价格缺失 / 为 0 → 400 INVALID_PRICING', async () => {
    setupQuery()

    const missing = await request(app)
      .put('/api/v1/agent-listings/bsc/7/pricing')
      .send({ pricingType: 'per_call' })
    expect(missing.status).toBe(400)
    expect(missing.body.error).toBe('INVALID_PRICING')

    const zero = await request(app)
      .put('/api/v1/agent-listings/bsc/7/pricing')
      .send({ pricingType: 'per_call', priceUsdCents: 0 })
    expect(zero.status).toBe(400)
    expect(zero.body.error).toBe('INVALID_PRICING')
  })

  it('价格不是整数美分 / 越界 → 400 INVALID_PRICING', async () => {
    setupQuery()

    const decimal = await request(app)
      .put('/api/v1/agent-listings/bsc/7/pricing')
      .send({ pricingType: 'per_call', priceUsdCents: 0.5 })
    expect(decimal.status).toBe(400)
    expect(decimal.body.error).toBe('INVALID_PRICING')

    const tooHigh = await request(app)
      .put('/api/v1/agent-listings/bsc/7/pricing')
      .send({ pricingType: 'per_call', priceUsdCents: 10_000_001 })
    expect(tooHigh.status).toBe(400)
    expect(tooHigh.body.error).toBe('INVALID_PRICING')
  })

  it('pricingType 非法 → 400 INVALID_PRICING', async () => {
    setupQuery()

    const res = await request(app)
      .put('/api/v1/agent-listings/bsc/7/pricing')
      .send({ pricingType: 'per_use', priceUsdCents: 1000 })

    expect(res.status).toBe(400)
    expect(res.body.error).toBe('INVALID_PRICING')
  })

  it('无上架记录 → 404 LISTING_NOT_FOUND', async () => {
    setupQuery({ listing: null })

    const res = await request(app)
      .put('/api/v1/agent-listings/bsc/7/pricing')
      .send({ pricingType: 'per_call', priceUsdCents: 1000 })

    expect(res.status).toBe(404)
    expect(res.body.error).toBe('LISTING_NOT_FOUND')
  })

  it('非 owner → 403 NOT_OWNER', async () => {
    setupQuery()
    readAgentOwnerMock.mockResolvedValue(OTHER)

    const res = await request(app)
      .put('/api/v1/agent-listings/bsc/7/pricing')
      .send({ pricingType: 'per_call', priceUsdCents: 1000 })

    expect(res.status).toBe(403)
    expect(res.body.error).toBe('NOT_OWNER')
  })
})

describe('GET /api/v1/agent-listings/:chain/:agentId', () => {
  it('公开读取上架状态（端点来自 agent_endpoints）', async () => {
    setupQuery()
    listEndpointsMock.mockResolvedValue([
      {
        id: 11,
        chain: 'bsc',
        agentId: 7,
        kind: 'a2a',
        url: ENDPOINT,
        protocolVersion: '',
        isPrimary: true,
        status: 'live',
        probeResult: probeOk,
        probedAt: 't3',
        retryAfter: null,
      },
    ])

    const res = await request(app).get('/api/v1/agent-listings/bsc/7')

    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({
      status: 'live',
      visibility: 'public',
      endpoint: ENDPOINT,
      retry_after: null,
    })
  })

  it('端点表尚无数据 → status=pending（不冒充 live）', async () => {
    setupQuery()

    const res = await request(app).get('/api/v1/agent-listings/bsc/7')

    expect(res.status).toBe(200)
    expect(res.body.status).toBe('pending')
    expect(res.body.endpoint).toBe('')
  })
})

describe('068 — 端点与探活只有 agent_endpoints 一个事实源', () => {
  const listingRow = {
    chain: 'bsc',
    agent_id: 7,
    visibility: 'public',
    pricing_type: 'free',
    price_wei: null,
    created_at: 't1',
    updated_at: 't2',
  }

  it('GET：端点 + 标签覆盖视图，定价/可见性来自 listing', async () => {
    setupQuery({ listing: listingRow })
    listEndpointsMock.mockResolvedValue([
      {
        id: 11,
        chain: 'bsc',
        agentId: 7,
        kind: 'mcp',
        url: 'https://new.example.com/mcp',
        protocolVersion: '',
        isPrimary: true,
        status: 'live',
        probeResult: { ok: true },
        probedAt: 't3',
        retryAfter: null,
      },
    ])
    getSpecMock.mockResolvedValue({ chain: 'bsc', agentId: 7, tags: ['defi'] })

    const res = await request(app).get('/api/v1/agent-listings/bsc/7')

    expect(res.status).toBe(200)
    expect(res.body.endpoint).toBe('https://new.example.com/mcp')
    expect(res.body.protocol).toBe('mcp')
    expect(res.body.status).toBe('live')
    expect(res.body.tags).toEqual(['defi'])
    expect(res.body.visibility).toBe('public')
    expect(res.body.pricing_type).toBe('free')
  })

  it('PUT：换协议后其它端点下架、标签落为 declared', async () => {
    setupQuery()

    const res = await request(app)
      .put('/api/v1/agent-listings/bsc/7')
      .send({ endpoint: ENDPOINT, protocol: 'mcp', tags: ['defi'] })

    expect(res.status).toBe(200)
    expect(delistOthersMock).toHaveBeenCalledWith('bsc', 7, 'mcp', ENDPOINT)
    expect(declareTagsMock).toHaveBeenCalledWith('bsc', 7, ['defi'], OWNER.toLowerCase())
  })

  it('PUT：端点已 failed 且未到期 → 429（不再读 listing 旧列）', async () => {
    const retryAfter = new Date(Date.now() + 60 * 60 * 1000).toISOString()
    setupQuery()
    listEndpointsMock.mockResolvedValue([
      {
        id: 12,
        chain: 'bsc',
        agentId: 7,
        kind: 'a2a',
        url: ENDPOINT,
        protocolVersion: '',
        isPrimary: true,
        status: 'failed',
        probeResult: { ok: false },
        probedAt: null,
        retryAfter,
      },
    ])

    const res = await request(app).put('/api/v1/agent-listings/bsc/7').send({ endpoint: ENDPOINT })

    expect(res.status).toBe(429)
    expect(res.body.retryAfter).toBe(retryAfter)
    expect(probeMock).not.toHaveBeenCalled()
  })
})
