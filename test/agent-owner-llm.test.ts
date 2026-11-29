import { describe, expect, it, vi, beforeEach } from 'vitest'

const queryMock = vi.hoisted(() => vi.fn())

vi.mock('../src/lib/db', () => ({ getPool: () => ({ query: queryMock }) }))
vi.mock('../src/lib/crypto', () => ({ decryptApiKey: (value: string) => `dec:${value}` }))
vi.mock('../src/config', () => ({ config: { masterEncryptionKey: 'test-key' } }))
vi.mock('../src/services/chain-data-reader', () => ({ log: { warn: vi.fn() } }))

import { hasDefaultLlmKey, resolveAgentOwnerLlmKey } from '../src/services/agent-owner-llm'

beforeEach(() => {
  queryMock.mockReset()
})

describe('resolveAgentOwnerLlmKey', () => {
  it("returns the agent owner's default key decrypted", async () => {
    queryMock.mockResolvedValue({
      rows: [{ api_key: 'enc', endpoint: 'https://llm.example/v1', model: 'gpt-4o' }],
    })

    const key = await resolveAgentOwnerLlmKey(12, 'bsc')

    expect(key).toEqual({ apiKey: 'dec:enc', endpoint: 'https://llm.example/v1', model: 'gpt-4o' })
    expect(queryMock).toHaveBeenCalledWith(expect.stringContaining('JOIN tenant_api_keys'), [12, 'bsc'])
  })

  it('only selects the explicitly default key', async () => {
    queryMock.mockResolvedValue({ rows: [] })

    await resolveAgentOwnerLlmKey(12, 'bsc')

    const sql = queryMock.mock.calls[0]![0] as string
    expect(sql).toContain('k.is_active = true')
    expect(sql).toContain('k.is_default = true')
    expect(sql).not.toContain('ORDER BY')
  })

  it('returns null when the developer has no active key', async () => {
    queryMock.mockResolvedValue({ rows: [] })

    await expect(resolveAgentOwnerLlmKey(12, 'bsc')).resolves.toBeNull()
  })

  it('maps central agents to the central chain', async () => {
    queryMock.mockResolvedValue({ rows: [] })

    await resolveAgentOwnerLlmKey(-3, 'bsc')

    expect(queryMock).toHaveBeenCalledWith(expect.any(String), [-3, 'central'])
  })

  it('fails closed on a database error', async () => {
    queryMock.mockRejectedValue(new Error('db down'))

    await expect(resolveAgentOwnerLlmKey(12, 'bsc')).resolves.toBeNull()
  })
})

describe('hasDefaultLlmKey', () => {
  it('is true when the owner has an active default key', async () => {
    queryMock.mockResolvedValue({ rows: [{ '?column?': 1 }] })

    await expect(hasDefaultLlmKey('0xABC')).resolves.toBe(true)
    const sql = queryMock.mock.calls[0]![0] as string
    expect(sql).toContain('k.is_active = true')
    expect(sql).toContain('k.is_default = true')
  })

  it('is false when only non-default keys exist', async () => {
    queryMock.mockResolvedValue({ rows: [] })

    await expect(hasDefaultLlmKey('0xABC')).resolves.toBe(false)
  })

  it('is false without an owner', async () => {
    await expect(hasDefaultLlmKey(null)).resolves.toBe(false)
    expect(queryMock).not.toHaveBeenCalled()
  })

  it('fails closed on a database error', async () => {
    queryMock.mockRejectedValue(new Error('db down'))

    await expect(hasDefaultLlmKey('0xABC')).resolves.toBe(false)
  })
})
