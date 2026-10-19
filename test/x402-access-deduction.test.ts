// Actora Gateway — PC-2 按次扣费审计（ActoraPaymentStore）单测。
// 覆盖：recordAccessDeduction 占位写入（PENDING_RAIL + 幂等判定）、
//       deleteAccessDeduction 仅回滚占位行（不触碰已结算/历史记录）。
import { describe, it, expect, vi, beforeEach } from 'vitest'

const queryMock = vi.hoisted(() => vi.fn())

vi.mock('../src/lib/db', () => ({ getPool: () => ({ query: queryMock }) }))
vi.mock('../src/config', () => ({ config: {} }))
vi.mock('../src/services/chain-data-reader', () => ({
  chainDataReader: {},
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}))
vi.mock('../src/services/chain-config', () => ({ normalizeChain: () => null }))

import { ActoraPaymentStore } from '../src/services/payments-bridge'
import { PENDING_RAIL } from '../src/services/a2a-pay-log'

const store = new ActoraPaymentStore()
const ENTRY = {
  refId: 'task:42',
  subscriber: '0xABC',
  resource: '7',
  amountWei: '1000',
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('ActoraPaymentStore.recordAccessDeduction (PC-2)', () => {
  it('首次扣费：写入 PENDING_RAIL 占位行并返回 true（子地址归一、agent_id 数字）', async () => {
    queryMock.mockResolvedValue({ rowCount: 1 })

    await expect(store.recordAccessDeduction(ENTRY)).resolves.toBe(true)

    const [sql, params] = queryMock.mock.calls[0]
    expect(String(sql)).toContain('INSERT INTO a2a_pay_log')
    expect(String(sql)).toContain('ON CONFLICT (payer, agent_id, ref_id) DO NOTHING')
    expect(params).toEqual(['0xabc', 7, '1000', 'task:42', PENDING_RAIL])
  })

  it('ref 已存在（唯一键冲突）：返回 false → 引擎幂等短路，不重复扣费', async () => {
    queryMock.mockResolvedValue({ rowCount: 0 })

    await expect(store.recordAccessDeduction(ENTRY)).resolves.toBe(false)
  })
})

describe('ActoraPaymentStore.deleteAccessDeduction (PC-2)', () => {
  it('仅删除 PENDING_RAIL 占位行（已结算/历史 rail 不受影响）', async () => {
    queryMock.mockResolvedValue({ rowCount: 1 })

    await store.deleteAccessDeduction('task:42')

    const [sql, params] = queryMock.mock.calls[0]
    expect(String(sql)).toContain('DELETE FROM a2a_pay_log')
    expect(String(sql)).toContain('rail = $2')
    expect(params).toEqual(['task:42', PENDING_RAIL])
  })
})
