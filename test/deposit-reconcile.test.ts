// ---------------------------------------------------------------------------
// Actora Gateway — 订单地址存款对账单测（D10）
// 覆盖：无差异 / 少付与多付识别 / 非法行与读链失败跳过 / 汇总口径。
// ---------------------------------------------------------------------------
import { describe, it, expect, vi } from 'vitest'

vi.mock('../src/services/chain-data-reader', () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  chainDataReader: { getErc20Balance: vi.fn() },
}))

import { reconcileDeposits } from '../src/services/deposit-reconcile'

const USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913'
const ADDR_A = '0x1111111111111111111111111111111111111111'
const ADDR_B = '0x2222222222222222222222222222222222222222'
const ADDR_C = '0x3333333333333333333333333333333333333333'

function executor(rows: any[]) {
  return { query: vi.fn().mockResolvedValue({ rows }) }
}

describe('reconcileDeposits', () => {
  it('余额 + 已归集 == 应得 → 无差异', async () => {
    const getBalance = vi.fn().mockResolvedValue(4_000_000n)

    const result = await reconcileDeposits({
      executor: executor([
        {
          intent_id: 'pack-1',
          chain: 'base',
          address: ADDR_A,
          swept_units: '5000000',
          expected_units: '9000000',
          token_address: USDC,
        },
      ]),
      getBalance,
    })

    expect(result.checked).toBe(1)
    expect(result.skipped).toBe(0)
    expect(result.discrepancies).toEqual([])
    expect(result.totals).toEqual({
      expectedUnits: '9000000',
      sweptUnits: '5000000',
      balanceUnits: '4000000',
    })
    expect(getBalance).toHaveBeenCalledWith('base', USDC, ADDR_A)
  })

  it('少付与多付分别标记 shortfall / excess', async () => {
    const getBalance = vi.fn(async (_chain: string, _token: string, owner: string) => {
      if (owner === ADDR_A) return 1_000_000n
      return 20_000_000n
    })

    const result = await reconcileDeposits({
      executor: executor([
        {
          intent_id: 'pack-1',
          chain: 'base',
          address: ADDR_A,
          swept_units: '0',
          expected_units: '9000000',
          token_address: USDC,
        },
        {
          intent_id: 'plan-1',
          chain: 'base',
          address: ADDR_B,
          swept_units: '0',
          expected_units: '9000000',
          token_address: USDC,
        },
      ]),
      getBalance,
    })

    expect(result.checked).toBe(2)
    expect(result.discrepancies).toHaveLength(2)
    expect(result.discrepancies[0]).toMatchObject({
      type: 'shortfall',
      intentId: 'pack-1',
      diffUnits: '8000000',
    })
    expect(result.discrepancies[1]).toMatchObject({
      type: 'excess',
      intentId: 'plan-1',
      diffUnits: '-11000000',
    })
  })

  it('非法链 / 非法地址 / 读链失败 → 跳过且不进入汇总', async () => {
    const getBalance = vi.fn(async (_chain: string, _token: string, owner: string) => {
      if (owner === ADDR_B) throw new Error('rpc down')
      return 1_000_000n
    })

    const result = await reconcileDeposits({
      executor: executor([
        { intent_id: 'bad-chain', chain: 'solana', address: ADDR_A, swept_units: '0', expected_units: '1', token_address: USDC },
        { intent_id: 'bad-address', chain: 'base', address: 'not-an-address', swept_units: '0', expected_units: '1', token_address: USDC },
        { intent_id: 'rpc-fail', chain: 'base', address: ADDR_B, swept_units: '0', expected_units: '1', token_address: USDC },
        { intent_id: 'ok', chain: 'base', address: ADDR_C, swept_units: '0', expected_units: '1000000', token_address: USDC },
      ]),
      getBalance,
    })

    expect(result.checked).toBe(1)
    expect(result.skipped).toBe(3)
    expect(result.totals).toEqual({
      expectedUnits: '1000000',
      sweptUnits: '0',
      balanceUnits: '1000000',
    })
    expect(result.discrepancies).toEqual([])
  })
})
