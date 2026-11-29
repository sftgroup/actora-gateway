// ---------------------------------------------------------------------------
// Actora Gateway — Keel market listing 客户端（P4）
// ---------------------------------------------------------------------------
// 只覆盖与 Keel 的请求/响应契约：挑战字段、提交体回放、错误映射。
// ---------------------------------------------------------------------------
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { config } from '../src/config'
import {
  KEEL_LISTING_ASSET,
  KEEL_LISTING_NETWORK,
  KeelListingError,
  createListingChallenge,
  defaultListingMeta,
  deleteListing,
  findMyListing,
  listMyListingsSince,
  registerListing,
  registerListingUnsigned,
  updateListing,
  type ListingTypedData,
} from '../src/services/keel-listings'

const PAY_TO = '0x00000000000000000000000000000000000000dd'
const SIGNATURE = `0x${'ab'.repeat(65)}`

const TYPED_DATA: ListingTypedData = {
  domain: { name: 'Keel Market', version: '1', chainId: 8453 },
  types: { Listing: [{ name: 'payTo', type: 'address' }] },
  primaryType: 'Listing',
  message: {
    payTo: PAY_TO,
    network: KEEL_LISTING_NETWORK,
    asset: KEEL_LISTING_ASSET,
    amount: '0',
    method: 'eip3009',
    name: '',
    nonce: '0xnonce',
    issuedAt: '1794347704729',
  },
}

const original = {
  url: config.keelX402PaymentsUrl,
  key: config.keelX402PaymentsKey,
}

beforeEach(() => {
  config.keelX402PaymentsUrl = 'https://keel.test/v1/payment'
  config.keelX402PaymentsKey = 'sk_test'
})

afterEach(() => {
  config.keelX402PaymentsUrl = original.url
  config.keelX402PaymentsKey = original.key
  vi.unstubAllGlobals()
})

describe('createListingChallenge', () => {
  it('按 payTo / network / asset 取挑战并回传 typedData', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ nonce: '0xnonce', expiresAt: '2026-11-11T00:10:00.000Z', typedData: TYPED_DATA }),
    })
    vi.stubGlobal('fetch', fetchMock)

    const challenge = await createListingChallenge(PAY_TO)

    expect(challenge.nonce).toBe('0xnonce')
    expect(challenge.typedData.message.payTo).toBe(PAY_TO)
    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe('https://keel.test/v1/payment/market/listings/challenge')
    expect(JSON.parse(init.body)).toEqual({
      payTo: PAY_TO,
      network: KEEL_LISTING_NETWORK,
      asset: KEEL_LISTING_ASSET,
    })
    expect(init.headers.Authorization).toBe('Bearer sk_test')
  })

  it('目录元数据随挑战提交（service 而非 serviceName）', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ nonce: '0xnonce', typedData: TYPED_DATA }),
    })
    vi.stubGlobal('fetch', fetchMock)

    await createListingChallenge(PAY_TO, defaultListingMeta('actora-agent-call', '10000'))

    const body = JSON.parse(fetchMock.mock.calls[0][1].body)
    expect(body).toMatchObject({
      payTo: PAY_TO,
      network: KEEL_LISTING_NETWORK,
      asset: KEEL_LISTING_ASSET,
      amount: '10000',
      service: 'actora-agent-call',
      name: 'Actora Agent Call',
      httpMethod: 'POST',
      tags: ['ai-agent', 'mcp'],
      decimals: 6,
      eip3009: { name: 'USD Coin', version: '2' },
    })
    expect(body.endpoint).toMatch(/\/mcp$/)
    expect(body.serviceName).toBeUndefined()
  })
})

describe('registerListing', () => {
  it('只回放挑战消息 + 签名（元数据已在 challenge 阶段提交）', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 201,
      json: async () => ({
        id: 'lst-9',
        status: 'approved',
        payTo: PAY_TO,
        network: KEEL_LISTING_NETWORK,
        asset: KEEL_LISTING_ASSET,
        service: 'actora-agent-call',
      }),
    })
    vi.stubGlobal('fetch', fetchMock)

    const listing = await registerListing({
      payTo: PAY_TO,
      signature: SIGNATURE,
      typedData: TYPED_DATA,
    })

    expect(listing).toMatchObject({ id: 'lst-9', status: 'approved', service: 'actora-agent-call' })
    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe('https://keel.test/v1/payment/market/listings')
    expect(JSON.parse(init.body)).toEqual({
      ...TYPED_DATA.message,
      signature: SIGNATURE,
    })
  })

  it('挑战消息 network/asset 不符 → 本地拒绝，不发请求', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)

    await expect(
      registerListing({
        payTo: PAY_TO,
        signature: SIGNATURE,
        typedData: { ...TYPED_DATA, message: { ...TYPED_DATA.message, network: 'eip155:1' } },
      }),
    ).rejects.toMatchObject({ code: 'CHALLENGE_MISMATCH', status: 400 })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('签名不是 65 字节 → 本地拒绝', async () => {
    await expect(
      registerListing({ payTo: PAY_TO, signature: '0xdead', typedData: TYPED_DATA }),
    ).rejects.toMatchObject({ code: 'INVALID_SIGNATURE', status: 400 })
  })

  it('Keel 403 → KeelListingError 透出 code/status', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: false,
        status: 403,
        json: async () => ({ code: 'OWNERSHIP_PROOF_FAILED', message: 'signature is not a valid EIP-712 signature' }),
      }),
    )

    const err = await registerListing({
      payTo: PAY_TO,
      signature: SIGNATURE,
      typedData: TYPED_DATA,
    }).catch((e) => e)

    expect(err).toBeInstanceOf(KeelListingError)
    expect(err).toMatchObject({ code: 'OWNERSHIP_PROOF_FAILED', status: 403 })
  })

  it('未配置 payments key → KEEL_NOT_CONFIGURED', async () => {
    config.keelX402PaymentsKey = ''
    await expect(createListingChallenge(PAY_TO)).rejects.toMatchObject({
      code: 'KEEL_NOT_CONFIGURED',
      status: 503,
    })
  })
})

describe('registerListingUnsigned（免签名登记）', () => {
  it('直接 POST payTo / network / asset + 目录元数据，不带签名与挑战', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 201,
      json: async () => ({
        id: 'lst-10',
        status: 'approved',
        payTo: PAY_TO,
        network: KEEL_LISTING_NETWORK,
        asset: KEEL_LISTING_ASSET,
        service: 'actora-agent-call',
      }),
    })
    vi.stubGlobal('fetch', fetchMock)

    const listing = await registerListingUnsigned({
      payTo: PAY_TO,
      meta: defaultListingMeta('actora-agent-call', '10000'),
    })

    expect(listing).toMatchObject({ id: 'lst-10', status: 'approved' })
    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe('https://keel.test/v1/payment/market/listings')
    const body = JSON.parse(init.body)
    expect(body).toMatchObject({
      payTo: PAY_TO,
      network: KEEL_LISTING_NETWORK,
      asset: KEEL_LISTING_ASSET,
      amount: '10000',
      service: 'actora-agent-call',
    })
    expect(body.signature).toBeUndefined()
  })

  it('Keel 409 ALREADY_LISTED → 透出 code/status', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: false,
        status: 409,
        json: async () => ({ code: 'ALREADY_LISTED', message: 'listing already exists' }),
      }),
    )

    await expect(registerListingUnsigned({ payTo: PAY_TO })).rejects.toMatchObject({
      code: 'ALREADY_LISTED',
      status: 409,
    })
  })
})

describe('updateListing（自助改价 / 改元数据）', () => {
  it('PATCH /market/listings/:id，只传要改的字段', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        id: 'a22c9c58e2229ee2ca86f41d4446d137',
        status: 'approved',
        payTo: PAY_TO,
        network: KEEL_LISTING_NETWORK,
        asset: KEEL_LISTING_ASSET,
        service: 'actora-agent-call',
        amount: '25000',
      }),
    })
    vi.stubGlobal('fetch', fetchMock)

    const listing = await updateListing('a22c9c58e2229ee2ca86f41d4446d137', { amount: '25000' })

    expect(listing).toMatchObject({ id: 'a22c9c58e2229ee2ca86f41d4446d137', amount: '25000' })
    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe('https://keel.test/v1/payment/market/listings/a22c9c58e2229ee2ca86f41d4446d137')
    expect(init.method).toBe('PATCH')
    expect(JSON.parse(init.body)).toEqual({ amount: '25000' })
    expect(init.headers.Authorization).toBe('Bearer sk_test')
  })

  it('listing id 非法 → 本地拒绝，不发请求', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)

    await expect(updateListing('../../etc/passwd', { amount: '1' })).rejects.toMatchObject({
      code: 'INVALID_LISTING_ID',
      status: 400,
    })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('Keel 409（service 冲突）→ 透出 code/status', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: false,
        status: 409,
        json: async () => ({ code: 'ALREADY_LISTED', message: 'service already exists for this payTo' }),
      }),
    )

    const err = await updateListing('a22c9c58e2229ee2ca86f41d4446d137', { service: 'dup' }).catch((e) => e)

    expect(err).toBeInstanceOf(KeelListingError)
    expect(err).toMatchObject({ code: 'ALREADY_LISTED', status: 409 })
  })
})

describe('listMyListingsSince（增量对账）', () => {
  it('携带 since/limit/offset，合并墓碑并给出 maxCursor', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        total: 2,
        listings: [
          {
            id: 'lst-1',
            payTo: PAY_TO,
            network: KEEL_LISTING_NETWORK,
            asset: KEEL_LISTING_ASSET,
            status: 'approved',
            updatedAt: '2026-11-12T01:00:00.000Z',
          },
          {
            id: 'lst-2',
            payTo: PAY_TO,
            network: KEEL_LISTING_NETWORK,
            asset: KEEL_LISTING_ASSET,
            status: 'deleted',
            deletedAt: '2026-11-12T02:00:00.000Z',
          },
        ],
      }),
    })
    vi.stubGlobal('fetch', fetchMock)

    const result = await listMyListingsSince('2026-11-12T00:00:00.000Z', { limit: 200, offset: 0 })

    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe(
      'https://keel.test/v1/payment/market/listings/mine?since=2026-11-12T00%3A00%3A00.000Z&limit=200',
    )
    expect(init.method).toBe('GET')
    expect(result.total).toBe(2)
    expect(result.maxCursor).toBe('2026-11-12T02:00:00.000Z')
    expect(result.listings[1]).toMatchObject({ id: 'lst-2', status: 'deleted' })
  })
})

describe('deleteListing（自助下架）', () => {
  it('DELETE /market/listings/:id，204 无 body', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 204,
      json: async () => {
        throw new Error('no body')
      },
    })
    vi.stubGlobal('fetch', fetchMock)

    await expect(deleteListing('29fb4a016c3630de053ddc4d8e5b16e5')).resolves.toBeUndefined()

    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe('https://keel.test/v1/payment/market/listings/29fb4a016c3630de053ddc4d8e5b16e5')
    expect(init.method).toBe('DELETE')
    expect(init.body).toBeUndefined()
  })

  it('404 → 透出 NOT_FOUND/404（供调用方决定是否退化为隐藏）', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: false,
        status: 404,
        json: async () => ({ code: 'NOT_FOUND', message: 'listing not found' }),
      }),
    )

    await expect(deleteListing('29fb4a016c3630de053ddc4d8e5b16e5')).rejects.toMatchObject({
      code: 'NOT_FOUND',
      status: 404,
    })
  })
})

describe('findMyListing（重复登记接管）', () => {
  const mine = {
    listings: [
      {
        id: 'lst-other',
        payTo: '0x00000000000000000000000000000000000000aa',
        network: KEEL_LISTING_NETWORK,
        asset: KEEL_LISTING_ASSET,
        amount: '0',
        status: 'approved',
        service: 'actora-agent-call',
      },
      {
        id: 'lst-exact',
        payTo: PAY_TO,
        network: KEEL_LISTING_NETWORK,
        asset: KEEL_LISTING_ASSET,
        amount: '0',
        status: 'approved',
        service: 'actora-agent-call',
      },
      {
        id: 'lst-empty',
        payTo: PAY_TO,
        network: KEEL_LISTING_NETWORK,
        asset: KEEL_LISTING_ASSET,
        amount: '0',
        status: 'approved',
        service: '',
      },
      {
        id: 'lst-rejected',
        payTo: PAY_TO,
        network: KEEL_LISTING_NETWORK,
        asset: KEEL_LISTING_ASSET,
        amount: '0',
        status: 'rejected',
        service: 'actora-agent-call',
      },
    ],
  }

  it('GET /market/listings/mine，优先 service 精确匹配', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => mine })
    vi.stubGlobal('fetch', fetchMock)

    const found = await findMyListing(PAY_TO, 'actora-agent-call')

    expect(found?.id).toBe('lst-exact')
    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe('https://keel.test/v1/payment/market/listings/mine')
    expect(init.method).toBe('GET')
    expect(init.body).toBeUndefined()
  })

  it('没有 service 精确匹配时回落到空 service 条目', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => mine }))

    const found = await findMyListing(PAY_TO, 'another-service')

    expect(found?.id).toBe('lst-empty')
  })

  it('只接管 approved；找不到返回 null', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({ listings: [mine.listings[3]] }),
      }),
    )

    await expect(findMyListing(PAY_TO, 'actora-agent-call')).resolves.toBeNull()
  })
})
