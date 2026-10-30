// payout_address 解析：链上 agent 只认自己配置的地址；自营（负 ID）agent 回落平台钱包。
import { beforeEach, describe, expect, it, vi } from 'vitest'

const queryMock = vi.hoisted(() => vi.fn())
const cfg = vi.hoisted(() => ({ x402PayTo: '0x9999999999999999999999999999999999999999' }))

vi.mock('../src/lib/db', () => ({ getPool: () => ({ query: queryMock }) }))
vi.mock('../src/config', () => ({ config: cfg }))
vi.mock('../src/services/chain-data-reader', () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}))

import { clearAgentPayoutCache, resolveAgentPayee, resolveAgentPayout } from '../src/services/agent-payout'

const OWNER = '0x1111111111111111111111111111111111111111'
const CUSTOM = '0x2222222222222222222222222222222222222222'

beforeEach(() => {
  vi.clearAllMocks()
  clearAgentPayoutCache()
  cfg.x402PayTo = '0x9999999999999999999999999999999999999999'
  queryMock.mockResolvedValue({ rows: [] })
})

describe('resolveAgentPayout', () => {
  it('已配置 → 返回该地址（source=configured）', async () => {
    queryMock.mockResolvedValue({ rows: [{ payout_address: CUSTOM, owner: OWNER }] })

    await expect(resolveAgentPayout(5, 'bsc')).resolves.toEqual({ payTo: CUSTOM, source: 'configured' })
  })

  it('等于 owner → source=owner（迁移回填 / 索引器初始化）', async () => {
    queryMock.mockResolvedValue({ rows: [{ payout_address: OWNER, owner: OWNER }] })

    await expect(resolveAgentPayout(5, 'bsc')).resolves.toEqual({ payTo: OWNER, source: 'owner' })
  })

  it('未配置 → null（调用方须 409，不得回落到平台地址）', async () => {
    await expect(resolveAgentPayout(5, 'bsc')).resolves.toBeNull()
  })

  it('地址非法 → null', async () => {
    queryMock.mockResolvedValue({ rows: [{ payout_address: 'not-an-address', owner: OWNER }] })

    await expect(resolveAgentPayout(5, 'bsc')).resolves.toBeNull()
  })
})

describe('resolveAgentPayee', () => {
  it('自营（负 ID）未配置 → 回落平台收款钱包（卖自家产品的收入）', async () => {
    await expect(resolveAgentPayee(-3, 'bsc')).resolves.toEqual({
      payTo: cfg.x402PayTo,
      source: 'platform',
    })
  })

  it('自营（负 ID）已配置 → 用自己配置的地址', async () => {
    queryMock.mockResolvedValue({ rows: [{ payout_address: CUSTOM, owner: OWNER }] })

    await expect(resolveAgentPayee(-3, 'bsc')).resolves.toEqual({ payTo: CUSTOM, source: 'configured' })
  })

  it('自营（负 ID）且平台钱包未配置 → null', async () => {
    cfg.x402PayTo = ''

    await expect(resolveAgentPayee(-3, 'bsc')).resolves.toBeNull()
  })
})
