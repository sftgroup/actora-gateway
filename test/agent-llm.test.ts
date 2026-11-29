import { describe, expect, it, vi, beforeEach } from 'vitest'

const queryMock = vi.hoisted(() => vi.fn())

vi.mock('../src/lib/db', () => ({ getPool: () => ({ query: queryMock }) }))
vi.mock('../src/lib/crypto', () => ({
  decryptApiKey: (value: string) => {
    if (value === 'bad') throw new Error('bad ciphertext')
    return `dec:${value}`
  },
}))
vi.mock('../src/config', () => ({ config: { masterEncryptionKey: 'test-key' } }))
vi.mock('../src/services/chain-data-reader', () => ({ log: { warn: vi.fn() } }))

import { checkAgentPlatformDailyCap, resolveAgentLlm } from '../src/services/agent-llm'

const ROW = {
  tenant_id: 'tenant-1',
  wallet_address: '0xowner',
  api_key: null as string | null,
  endpoint: null as string | null,
  key_model: null as string | null,
  use_platform_llm: false,
  platform_llm_model: null as string | null,
  platform_llm_daily_limit: 500,
}

beforeEach(() => {
  queryMock.mockReset()
})

describe('resolveAgentLlm', () => {
  it('prefers the developer default BYOK even when platform fallback is enabled', async () => {
    queryMock.mockResolvedValue({
      rows: [{ ...ROW, api_key: 'enc', endpoint: 'https://llm.example/v1', key_model: 'gpt-4o', use_platform_llm: true }],
    })

    await expect(resolveAgentLlm(12, 'bsc')).resolves.toEqual({
      mode: 'byok',
      key: { apiKey: 'dec:enc', endpoint: 'https://llm.example/v1', model: 'gpt-4o' },
    })
    const sql = queryMock.mock.calls[0]![0] as string
    expect(sql).toContain('k.is_active = true')
    expect(sql).toContain('k.is_default = true')
  })

  it('returns the platform context when enabled without a BYOK key', async () => {
    queryMock.mockResolvedValue({
      rows: [{ ...ROW, use_platform_llm: true, platform_llm_model: 'gpt-4o-mini', platform_llm_daily_limit: 50 }],
    })

    await expect(resolveAgentLlm(12, 'base')).resolves.toEqual({
      mode: 'platform',
      ownerTenantId: 'tenant-1',
      ownerWallet: '0xowner',
      model: 'gpt-4o-mini',
      dailyLimit: 50,
    })
    expect(queryMock).toHaveBeenCalledWith(expect.any(String), [12, 'base'])
  })

  it('keeps 0 as "no daily cap" instead of falling back to 500', async () => {
    queryMock.mockResolvedValue({
      rows: [{ ...ROW, use_platform_llm: true, platform_llm_daily_limit: 0 }],
    })

    const llm = await resolveAgentLlm(12, 'bsc')
    expect(llm).toMatchObject({ mode: 'platform', model: null, dailyLimit: 0 })
  })

  it('returns none when the developer has neither BYOK nor the platform switch', async () => {
    queryMock.mockResolvedValue({ rows: [{ ...ROW }] })

    await expect(resolveAgentLlm(12, 'bsc')).resolves.toEqual({ mode: 'none', reason: 'no_key' })
  })

  it('returns none when the agent has no owning tenant', async () => {
    queryMock.mockResolvedValue({ rows: [] })

    await expect(resolveAgentLlm(12, 'bsc')).resolves.toEqual({
      mode: 'none',
      reason: 'no_tenant',
    })
  })

  it('uses the platform fallback when the stored BYOK cannot be decrypted', async () => {
    queryMock.mockResolvedValue({ rows: [{ ...ROW, api_key: 'bad', use_platform_llm: true }] })

    const llm = await resolveAgentLlm(12, 'bsc')
    expect(llm).toMatchObject({ mode: 'platform', ownerTenantId: 'tenant-1' })
  })

  it('maps central agents to the central chain', async () => {
    queryMock.mockResolvedValue({ rows: [] })

    await resolveAgentLlm(-3, 'bsc')

    expect(queryMock).toHaveBeenCalledWith(expect.any(String), [-3, 'central'])
  })

  it('fails closed on a database error', async () => {
    queryMock.mockRejectedValue(new Error('db down'))

    await expect(resolveAgentLlm(12, 'bsc')).resolves.toEqual({
      mode: 'none',
      reason: 'no_tenant',
    })
  })
})

describe('checkAgentPlatformDailyCap', () => {
  it('returns null below the limit', async () => {
    queryMock.mockResolvedValue({ rows: [{ used: 12 }] })

    await expect(checkAgentPlatformDailyCap(12, 500)).resolves.toBeNull()
    const sql = queryMock.mock.calls[0]![0] as string
    expect(sql).toContain("key_source = 'platform_agent'")
  })

  it('reports used/limit at or above the cap', async () => {
    queryMock.mockResolvedValue({ rows: [{ used: 500 }] })

    await expect(checkAgentPlatformDailyCap(12, 500)).resolves.toEqual({ used: 500, limit: 500 })
  })

  it('treats a non-positive limit as disabled without querying', async () => {
    await expect(checkAgentPlatformDailyCap(12, 0)).resolves.toBeNull()
    expect(queryMock).not.toHaveBeenCalled()
  })

  it('fails open on a database error', async () => {
    queryMock.mockRejectedValue(new Error('db down'))

    await expect(checkAgentPlatformDailyCap(12, 500)).resolves.toBeNull()
  })
})
