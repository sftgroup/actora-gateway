// Actora Gateway — 无钱包身份单测
// 覆盖：邮箱归一化 / 合成身份串稳定性 / 租户复用与创建。
import { describe, it, expect, beforeEach, vi } from 'vitest'

const queryMock = vi.hoisted(() => vi.fn())

vi.mock('../src/lib/db', () => ({ getPool: () => ({ query: queryMock }) }))
vi.mock('../src/services/chain-data-reader', () => ({
  log: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
}))

import {
  ensureWalletlessTenant,
  findTenantIdByAddress,
  findTenantIdByEmail,
  isWalletlessAddress,
  normalizeEmail,
  syntheticAddressForEmail,
} from '../src/services/walletless-identity'

beforeEach(() => {
  queryMock.mockReset()
})

describe('normalizeEmail', () => {
  it('去空格、转小写并校验格式', () => {
    expect(normalizeEmail('  Buyer@Example.COM ')).toBe('buyer@example.com')
    expect(normalizeEmail('not-an-email')).toBeNull()
    expect(normalizeEmail('')).toBeNull()
    expect(normalizeEmail(null)).toBeNull()
    expect(normalizeEmail(`${'a'.repeat(250)}@example.com`)).toBeNull()
  })
})

describe('syntheticAddressForEmail', () => {
  it('同一邮箱得到稳定地址，不同邮箱不同地址', () => {
    const a = syntheticAddressForEmail('buyer@example.com')
    expect(a).toMatch(/^stripe:[0-9a-f]{40}$/)
    expect(syntheticAddressForEmail('buyer@example.com')).toBe(a)
    expect(syntheticAddressForEmail('other@example.com')).not.toBe(a)
    expect(isWalletlessAddress(a)).toBe(true)
    expect(isWalletlessAddress('0xabc')).toBe(false)
  })
})

describe('ensureWalletlessTenant', () => {
  it('已有同身份租户时复用，并补写邮箱映射', async () => {
    queryMock
      .mockResolvedValueOnce({ rows: [{ id: 'tenant-existing' }] })
      .mockResolvedValueOnce({ rows: [] })

    const result = await ensureWalletlessTenant('buyer@example.com')

    expect(result).toEqual({
      tenantId: 'tenant-existing',
      address: syntheticAddressForEmail('buyer@example.com'),
    })
    expect(queryMock).toHaveBeenCalledTimes(2)
    expect(String(queryMock.mock.calls[1][0])).toContain('tenant_identities')
    expect(queryMock.mock.calls[1][1]).toEqual(['tenant-existing', 'buyer@example.com'])
  })

  it('租户不存在时创建（继承 Free 档：plan_id + 正数配额）', async () => {
    queryMock
      .mockResolvedValueOnce({ rows: [] })                                        // SELECT id FROM tenants
      .mockResolvedValueOnce({ rows: [{ id: 'free-1', quota_daily: '5000' }] })   // SELECT ... FROM plans
      .mockResolvedValueOnce({ rows: [{ id: 'tenant-new' }] })                    // INSERT INTO tenants
      .mockResolvedValueOnce({ rows: [] })                                        // INSERT tenant_identities

    const result = await ensureWalletlessTenant('new@example.com')

    expect(result.tenantId).toBe('tenant-new')
    const insertSql = String(queryMock.mock.calls[2][0])
    expect(insertSql).toContain('INSERT INTO tenants')
    expect(insertSql).toContain('ON CONFLICT (wallet_address) DO UPDATE')
    expect(queryMock.mock.calls[2][1]).toEqual([
      syntheticAddressForEmail('new@example.com'),
      'free-1',
      5000,
    ])
  })
})

describe('find*', () => {
  it('按邮箱 / 地址查租户 id', async () => {
    queryMock.mockResolvedValueOnce({ rows: [{ tenant_id: 'tenant-email' }] })
    await expect(findTenantIdByEmail('buyer@example.com')).resolves.toBe('tenant-email')

    queryMock.mockResolvedValueOnce({ rows: [{ id: 'tenant-address' }] })
    await expect(findTenantIdByAddress('0xABCDEF')).resolves.toBe('tenant-address')
    expect(queryMock.mock.calls[1][1]).toEqual(['0xabcdef'])

    queryMock.mockResolvedValueOnce({ rows: [] })
    await expect(findTenantIdByEmail('none@example.com')).resolves.toBeNull()
  })
})
