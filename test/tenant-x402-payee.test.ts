// ---------------------------------------------------------------------------
// Actora U1 — 租户 x402 收款地址登记（P4-1 迁移后：内部端点）
// ---------------------------------------------------------------------------
// 覆盖 GET/POST/DELETE /internal/v1/tenant/x402-payee(+challenge)：校验、
// Keel 错误映射、登记成功后落库。Keel 客户端本身在 keel-listings.test.ts 单测。
// P4-1：业务逻辑随 G4 迁入 routes/internal-tenant.ts，U0 壳层 /api/v1/tenant/* 仅转发。
// ---------------------------------------------------------------------------
import { beforeEach, describe, expect, it, vi } from 'vitest'
import express from 'express'
import request from 'supertest'

const payeeStore = vi.hoisted(() => ({
  getTenantPayee: vi.fn(),
  saveTenantPayee: vi.fn(),
  clearTenantPayee: vi.fn(),
  getTenantListingAmountWei: vi.fn(),
}))
vi.mock('../src/services/x402-payee', () => payeeStore)

const listingsMock = vi.hoisted(() => ({
  createListingChallenge: vi.fn(),
  registerListing: vi.fn(),
  registerListingUnsigned: vi.fn(),
  findMyListing: vi.fn(),
  updateListing: vi.fn(),
  deleteListing: vi.fn(),
}))
vi.mock('../src/services/keel-listings', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/services/keel-listings')>()
  return {
    ...actual,
    createListingChallenge: listingsMock.createListingChallenge,
    registerListing: listingsMock.registerListing,
    registerListingUnsigned: listingsMock.registerListingUnsigned,
    findMyListing: listingsMock.findMyListing,
    updateListing: listingsMock.updateListing,
    deleteListing: listingsMock.deleteListing,
  }
})

import internalTenantRouter from '../src/routes/internal-tenant'
import { KeelListingError } from '../src/services/keel-listings'

const app = express()
app.use(express.json())
app.use((req: any, _res, next) => {
  req.tenant = { id: 't-1', walletAddress: '0xowner', planId: null }
  next()
})
app.use('/internal/v1/tenant', internalTenantRouter)

const PAY_TO = '0x00000000000000000000000000000000000000dd'
const TYPED_DATA = {
  domain: { name: 'Keel Market', version: '1', chainId: 8453 },
  types: { Listing: [{ name: 'payTo', type: 'address' }] },
  primaryType: 'Listing',
  message: {
    payTo: PAY_TO,
    network: 'eip155:8453',
    asset: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913',
    amount: '0',
    method: 'eip3009',
    name: '',
    nonce: '0xnonce',
    issuedAt: '1794347704729',
  },
}
const SIGNATURE = `0x${'ab'.repeat(65)}`

const EMPTY_PAYEE = {
  payTo: null,
  verified: false,
  listingId: null,
  listingStatus: null,
  serviceName: null,
}

beforeEach(() => {
  payeeStore.getTenantPayee.mockReset().mockResolvedValue({ ...EMPTY_PAYEE })
  payeeStore.saveTenantPayee.mockReset().mockResolvedValue(undefined)
  payeeStore.clearTenantPayee.mockReset().mockResolvedValue(undefined)
  payeeStore.getTenantListingAmountWei.mockReset().mockResolvedValue('0')
  listingsMock.createListingChallenge.mockReset()
  listingsMock.registerListing.mockReset()
  listingsMock.registerListingUnsigned.mockReset()
  listingsMock.findMyListing.mockReset().mockResolvedValue(null)
  listingsMock.updateListing.mockReset().mockResolvedValue({ id: 'lst-1', status: 'approved' })
  listingsMock.deleteListing.mockReset().mockResolvedValue(undefined)
})

describe('GET /internal/v1/tenant/x402-payee', () => {
  it('未配置时返回空收款方（x402 不可用，不回落到平台地址）', async () => {
    const res = await request(app).get('/internal/v1/tenant/x402-payee')

    expect(res.status).toBe(200)
    expect(res.body.ready).toBe(false)
    expect(res.body.payee.payTo).toBeNull()
    expect(res.body.network).toBe('eip155:8453')
    expect(res.body.platform.basePayTo).toMatch(/^0x[0-9a-f]{40}$/i)
  })

  it('已 approved → ready=true', async () => {
    payeeStore.getTenantPayee.mockResolvedValue({
      payTo: PAY_TO,
      verified: true,
      listingId: 'lst-1',
      listingStatus: 'approved',
      serviceName: 'actora-agent-call',
    })

    const res = await request(app).get('/internal/v1/tenant/x402-payee')

    expect(res.body.ready).toBe(true)
    expect(res.body.payee).toMatchObject({ payTo: PAY_TO, listingStatus: 'approved' })
  })

  it('免签名登记（verified=false）但已 approved → ready=true', async () => {
    payeeStore.getTenantPayee.mockResolvedValue({
      payTo: PAY_TO,
      verified: false,
      listingId: 'lst-1',
      listingStatus: 'approved',
      serviceName: 'actora-agent-call',
    })

    const res = await request(app).get('/internal/v1/tenant/x402-payee')

    expect(res.body.ready).toBe(true)
  })
})

describe('POST /internal/v1/tenant/x402-payee/challenge', () => {
  it('非法地址 → 400', async () => {
    const res = await request(app)
      .post('/internal/v1/tenant/x402-payee/challenge')
      .send({ payTo: 'not-an-address' })

    expect(res.status).toBe(400)
    expect(res.body.error).toBe('INVALID_PAYEE_ADDRESS')
    expect(listingsMock.createListingChallenge).not.toHaveBeenCalled()
  })

  it('返回 EIP-712 typedData 供钱包签名（amount 同步展示价）', async () => {
    payeeStore.getTenantListingAmountWei.mockResolvedValue('10000')
    listingsMock.createListingChallenge.mockResolvedValue({
      nonce: '0xnonce',
      expiresAt: '2026-11-11T00:10:00.000Z',
      typedData: TYPED_DATA,
    })

    const res = await request(app)
      .post('/internal/v1/tenant/x402-payee/challenge')
      .send({ payTo: PAY_TO })

    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({
      payTo: PAY_TO,
      amount: '10000',
      nonce: '0xnonce',
      typedData: TYPED_DATA,
    })
    expect(listingsMock.createListingChallenge).toHaveBeenCalledWith(
      PAY_TO,
      expect.objectContaining({ amount: '10000', service: 'actora-agent-call' }),
    )
  })
})

describe('POST /internal/v1/tenant/x402-payee', () => {
  it('免签名登记成功（默认路径）→ 落库 verified=false 并返回 ready', async () => {
    payeeStore.getTenantListingAmountWei.mockResolvedValue('10000')
    listingsMock.registerListingUnsigned.mockResolvedValue({
      id: 'lst-9',
      status: 'approved',
      payTo: PAY_TO,
      network: 'eip155:8453',
      asset: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913',
    })
    payeeStore.getTenantPayee.mockResolvedValue({
      payTo: PAY_TO,
      verified: false,
      listingId: 'lst-9',
      listingStatus: 'approved',
      serviceName: 'actora-agent-call',
    })

    const res = await request(app)
      .post('/internal/v1/tenant/x402-payee')
      .send({ payTo: PAY_TO })

    expect(res.status).toBe(200)
    expect(res.body.ready).toBe(true)
    expect(listingsMock.registerListingUnsigned).toHaveBeenCalledWith({
      payTo: PAY_TO,
      meta: expect.objectContaining({ amount: '10000', service: 'actora-agent-call' }),
    })
    expect(listingsMock.registerListing).not.toHaveBeenCalled()
    expect(payeeStore.saveTenantPayee).toHaveBeenCalledWith('t-1', {
      payTo: PAY_TO,
      listingId: 'lst-9',
      listingStatus: 'approved',
      serviceName: 'actora-agent-call',
      verified: false,
    })
  })

  it('带签名登记（可选加强路径）→ 落库 verified=true', async () => {
    listingsMock.registerListing.mockResolvedValue({
      id: 'lst-9',
      status: 'approved',
      payTo: PAY_TO,
      network: 'eip155:8453',
      asset: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913',
    })
    payeeStore.getTenantPayee.mockResolvedValue({
      payTo: PAY_TO,
      verified: true,
      listingId: 'lst-9',
      listingStatus: 'approved',
      serviceName: 'actora-agent-call',
    })

    const res = await request(app)
      .post('/internal/v1/tenant/x402-payee')
      .send({ payTo: PAY_TO, signature: SIGNATURE, typedData: TYPED_DATA })

    expect(res.status).toBe(200)
    expect(res.body.ready).toBe(true)
    expect(listingsMock.registerListing).toHaveBeenCalledWith({
      payTo: PAY_TO,
      signature: SIGNATURE,
      typedData: TYPED_DATA,
    })
    expect(listingsMock.registerListingUnsigned).not.toHaveBeenCalled()
    expect(payeeStore.saveTenantPayee).toHaveBeenCalledWith('t-1', {
      payTo: PAY_TO,
      listingId: 'lst-9',
      listingStatus: 'approved',
      serviceName: 'actora-agent-call',
      verified: true,
    })
  })

  it('缺少 typedData → 400，不调 Keel', async () => {
    const res = await request(app)
      .post('/internal/v1/tenant/x402-payee')
      .send({ payTo: PAY_TO, signature: SIGNATURE })

    expect(res.status).toBe(400)
    expect(res.body.error).toBe('INVALID_CHALLENGE')
    expect(listingsMock.registerListing).not.toHaveBeenCalled()
  })

  it('Keel 拒绝所有权证明 → 透出 403 且不落库', async () => {
    listingsMock.registerListing.mockRejectedValue(
      new KeelListingError('INVALID_SIGNATURE', 403, 'signature is not a valid EIP-712 signature'),
    )

    const res = await request(app)
      .post('/internal/v1/tenant/x402-payee')
      .send({ payTo: PAY_TO, signature: SIGNATURE, typedData: TYPED_DATA })

    expect(res.status).toBe(403)
    expect(res.body.error).toBe('INVALID_SIGNATURE')
    expect(payeeStore.saveTenantPayee).not.toHaveBeenCalled()
  })

  it('Keel 409 ALREADY_LISTED → 接管已有 approved 条目，不再报错', async () => {
    listingsMock.registerListing.mockRejectedValue(
      new KeelListingError('ALREADY_LISTED', 409, 'listing already exists'),
    )
    listingsMock.findMyListing.mockResolvedValue({
      id: 'lst-existing',
      status: 'approved',
      payTo: PAY_TO,
      network: 'eip155:8453',
      asset: TYPED_DATA.message.asset,
      service: 'actora-agent-call',
      amount: '0',
    })

    const res = await request(app)
      .post('/internal/v1/tenant/x402-payee')
      .send({ payTo: PAY_TO, signature: SIGNATURE, typedData: TYPED_DATA })

    expect(res.status).toBe(200)
    expect(res.body.adopted).toBe(true)
    expect(res.body.listing.id).toBe('lst-existing')
    expect(payeeStore.saveTenantPayee).toHaveBeenCalledWith('t-1', {
      payTo: PAY_TO,
      listingId: 'lst-existing',
      listingStatus: 'approved',
      serviceName: 'actora-agent-call',
      verified: true,
    })
    expect(listingsMock.findMyListing).toHaveBeenCalledWith(PAY_TO, expect.any(String))
  })

  it('409 但平台名下找不到条目 → 仍按 409 返回', async () => {
    listingsMock.registerListing.mockRejectedValue(
      new KeelListingError('ALREADY_LISTED', 409, 'listing already exists'),
    )

    const res = await request(app)
      .post('/internal/v1/tenant/x402-payee')
      .send({ payTo: PAY_TO, signature: SIGNATURE, typedData: TYPED_DATA })

    expect(res.status).toBe(409)
    expect(res.body.error).toBe('ALREADY_LISTED')
    expect(payeeStore.saveTenantPayee).not.toHaveBeenCalled()
  })
})

describe('DELETE /internal/v1/tenant/x402-payee', () => {
  it('撤回收款地址 → 回到平台代收', async () => {
    const res = await request(app).delete('/internal/v1/tenant/x402-payee')

    expect(res.status).toBe(200)
    expect(payeeStore.clearTenantPayee).toHaveBeenCalledWith('t-1')
    expect(res.body.ready).toBe(false)
  })

  it('已登记过的地址 → 硬删除 Keel 条目（释放产品槽）', async () => {
    payeeStore.getTenantPayee.mockResolvedValue({
      payTo: PAY_TO,
      verified: true,
      listingId: 'lst-1',
      listingStatus: 'approved',
      serviceName: 'actora-agent-call',
    })

    const res = await request(app).delete('/internal/v1/tenant/x402-payee')

    expect(res.status).toBe(200)
    expect(listingsMock.deleteListing).toHaveBeenCalledWith('lst-1')
    expect(listingsMock.updateListing).not.toHaveBeenCalled()
  })

  it('DELETE 失败 → 退化为 amount=0 隐藏', async () => {
    payeeStore.getTenantPayee.mockResolvedValue({
      payTo: PAY_TO,
      verified: true,
      listingId: 'lst-1',
      listingStatus: 'approved',
      serviceName: 'actora-agent-call',
    })
    listingsMock.deleteListing.mockRejectedValue(new Error('keel down'))

    const res = await request(app).delete('/internal/v1/tenant/x402-payee')
    await new Promise((r) => setTimeout(r, 0))

    expect(res.status).toBe(200)
    expect(listingsMock.updateListing).toHaveBeenCalledWith('lst-1', { amount: '0' })
  })
})
