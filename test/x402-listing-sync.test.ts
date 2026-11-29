// ---------------------------------------------------------------------------
// Actora Gateway — Keel 目录展示价同步（PATCH）
// ---------------------------------------------------------------------------
// 调价后 amount 不能靠重新登记更新（已签名条目 409），只能 PATCH；
// 这里覆盖「已 approved 才同步、失败不影响本地调价」。
// ---------------------------------------------------------------------------
import { beforeEach, describe, expect, it, vi } from 'vitest'

const dbMock = vi.hoisted(() => ({ query: vi.fn() }))
vi.mock('../src/lib/db', () => ({ getPool: () => dbMock }))

const listingsMock = vi.hoisted(() => ({ updateListing: vi.fn(), findMyListing: vi.fn() }))
vi.mock('../src/services/keel-listings', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/services/keel-listings')>()
  return {
    ...actual,
    updateListing: listingsMock.updateListing,
    findMyListing: listingsMock.findMyListing,
  }
})

import { KeelListingError } from '../src/services/keel-listings'
import { syncTenantListingAmount } from '../src/services/x402-payee'

const OWNER = '0xabc0000000000000000000000000000000000001'
const LISTING = 'a22c9c58e2229ee2ca86f41d4446d137'

beforeEach(() => {
  dbMock.query.mockReset()
  listingsMock.updateListing.mockReset()
  listingsMock.findMyListing.mockReset()
})

describe('syncTenantListingAmount', () => {
  it('approved listing → 把最低按次价 PATCH 到 Keel', async () => {
    dbMock.query
      .mockResolvedValueOnce({
        rows: [{ id: 't-1', x402_listing_id: LISTING, x402_listing_status: 'approved' }],
      })
      .mockResolvedValueOnce({ rows: [{ cents: 2 }] })
    listingsMock.updateListing.mockResolvedValue({ id: LISTING, status: 'approved' })

    await syncTenantListingAmount(OWNER)

    expect(listingsMock.updateListing).toHaveBeenCalledWith(LISTING, { amount: '20000' })
  })

  it('未登记 / 未 approved → 不发 PATCH', async () => {
    dbMock.query.mockResolvedValueOnce({
      rows: [{ id: 't-1', x402_listing_id: null, x402_listing_status: null }],
    })

    await syncTenantListingAmount(OWNER)

    expect(listingsMock.updateListing).not.toHaveBeenCalled()
  })

  it('没有 Base 定价 Agent → amount 归零（目录隐藏）', async () => {
    dbMock.query
      .mockResolvedValueOnce({
        rows: [{ id: 't-1', x402_listing_id: LISTING, x402_listing_status: 'approved' }],
      })
      .mockResolvedValueOnce({ rows: [{ cents: null }] })
    listingsMock.updateListing.mockResolvedValue({ id: LISTING, status: 'approved' })

    await syncTenantListingAmount(OWNER)

    expect(listingsMock.updateListing).toHaveBeenCalledWith(LISTING, { amount: '0' })
  })

  it('Keel PATCH 失败 → 吞掉错误（不影响本地调价）', async () => {
    dbMock.query
      .mockResolvedValueOnce({
        rows: [{ id: 't-1', x402_listing_id: LISTING, x402_listing_status: 'approved' }],
      })
      .mockResolvedValueOnce({ rows: [{ cents: 1 }] })
    listingsMock.updateListing.mockRejectedValue(new Error('keel down'))

    await expect(syncTenantListingAmount(OWNER)).resolves.toBeUndefined()
  })

  it('本地 listing id 已失效（404）→ 按 payTo+service 找回并回写 DB', async () => {
    dbMock.query
      .mockResolvedValueOnce({
        rows: [
          {
            id: 't-1',
            x402_pay_to: '0xabc0000000000000000000000000000000000001',
            x402_service_name: 'actora-agent-call',
            x402_listing_id: LISTING,
            x402_listing_status: 'approved',
          },
        ],
      })
      .mockResolvedValueOnce({ rows: [{ cents: 3 }] })
      .mockResolvedValueOnce({ rows: [] })
    listingsMock.updateListing
      .mockRejectedValueOnce(new KeelListingError('NOT_FOUND', 404, 'listing not found'))
      .mockResolvedValueOnce({ id: 'new-listing', status: 'approved' })
    listingsMock.findMyListing.mockResolvedValue({
      id: 'new-listing',
      status: 'approved',
      payTo: '0xabc0000000000000000000000000000000000001',
      network: 'eip155:8453',
      asset: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913',
      service: 'actora-agent-call',
    })

    await syncTenantListingAmount(OWNER)

    expect(listingsMock.findMyListing).toHaveBeenCalledWith(
      '0xabc0000000000000000000000000000000000001',
      'actora-agent-call',
    )
    expect(listingsMock.updateListing).toHaveBeenLastCalledWith('new-listing', { amount: '30000' })
    const [sql, params] = dbMock.query.mock.calls[2]
    expect(sql).toContain('UPDATE tenants SET x402_listing_id')
    expect(params).toEqual(['new-listing', 'approved', 't-1'])
  })
})
