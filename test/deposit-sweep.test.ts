// ---------------------------------------------------------------------------
// Actora Gateway — 归集调度单测（D7 骨架）
// 覆盖：阈值跳过、稳定幂等 reference、单笔失败不中断。
// ---------------------------------------------------------------------------
import { describe, it, expect, vi } from 'vitest'
import { runDepositSweepTick, type SweepCandidate } from '../src/services/deposit-sweep'

const TOKEN = '0x8ac76a51cc950d9822d68b83fe1ad97b32cd580d'
const TREASURY = '0x9999999999999999999999999999999999999999'

function candidate(overrides: Partial<SweepCandidate> = {}): SweepCandidate {
  return {
    intentId: 'plan-1',
    walletId: 'w_1',
    chain: 'bsc',
    tokenAddress: TOKEN,
    units: 30_000_000n,
    ...overrides,
  }
}

describe('runDepositSweepTick', () => {
  it('低于阈值 / 无金库地址 → skipped，不转账', async () => {
    const send = vi.fn()
    const result = await runDepositSweepTick({
      minUnits: 20_000_000n,
      listSweepable: vi.fn().mockResolvedValue([
        candidate({ units: 1_000_000n }),
        candidate({ intentId: 'plan-2', units: 0n }),
        candidate({ intentId: 'plan-3', chain: 'base' }),
      ]),
      treasury: (chain) => (chain === 'bsc' ? TREASURY : ''),
      send,
      markSwept: vi.fn(),
    })

    expect(send).not.toHaveBeenCalled()
    expect(result).toEqual({ swept: 0, skipped: 3, failed: 0 })
  })

  it('达阈值 → 全额转出并记台账，reference 稳定', async () => {
    const send = vi.fn().mockResolvedValue({ txHash: `0x${'ab'.repeat(32)}`, status: 'submitted' })
    const markSwept = vi.fn().mockResolvedValue(undefined)

    const result = await runDepositSweepTick({
      minUnits: 20_000_000n,
      listSweepable: vi.fn().mockResolvedValue([candidate()]),
      treasury: () => TREASURY,
      send,
      markSwept,
    })

    expect(send).toHaveBeenCalledWith({
      walletId: 'w_1',
      to: TREASURY,
      amount: '30000000',
      chain: 'bsc',
      tokenAddress: TOKEN,
      reference: 'sweep:plan-1:30000000',
    })
    expect(markSwept).toHaveBeenCalledWith('plan-1', 30_000_000n, `0x${'ab'.repeat(32)}`)
    expect(result).toEqual({ swept: 1, skipped: 0, failed: 0 })
  })

  it('单笔失败只计数，后续候选继续', async () => {
    const send = vi
      .fn()
      .mockRejectedValueOnce(new Error('gas required'))
      .mockResolvedValueOnce({ txHash: `0x${'cd'.repeat(32)}`, status: 'submitted' })
    const markSwept = vi.fn().mockResolvedValue(undefined)

    const result = await runDepositSweepTick({
      minUnits: 20_000_000n,
      listSweepable: vi.fn().mockResolvedValue([candidate(), candidate({ intentId: 'plan-2' })]),
      treasury: () => TREASURY,
      send,
      markSwept,
    })

    expect(result).toEqual({ swept: 1, skipped: 0, failed: 1 })
    expect(markSwept).toHaveBeenCalledTimes(1)
    expect(markSwept).toHaveBeenCalledWith('plan-2', 30_000_000n, `0x${'cd'.repeat(32)}`)
  })

  it('失败后按 attempts 重试，成功则只记一次台账', async () => {
    const send = vi
      .fn()
      .mockRejectedValueOnce(new Error('timeout'))
      .mockRejectedValueOnce(new Error('timeout'))
      .mockResolvedValueOnce({ txHash: `0x${'ef'.repeat(32)}`, status: 'submitted' })
    const markSwept = vi.fn().mockResolvedValue(undefined)

    const result = await runDepositSweepTick({
      minUnits: 20_000_000n,
      listSweepable: vi.fn().mockResolvedValue([candidate()]),
      treasury: () => TREASURY,
      send,
      markSwept,
      attempts: 3,
      retryDelayMs: 0,
    })

    expect(send).toHaveBeenCalledTimes(3)
    expect(markSwept).toHaveBeenCalledTimes(1)
    expect(result).toEqual({ swept: 1, skipped: 0, failed: 0 })
  })

  it('重试耗尽 → onFailure 收到最后一次错误与尝试次数', async () => {
    const err = new Error('insufficient funds for gas')
    const send = vi.fn().mockRejectedValue(err)
    const onFailure = vi.fn()

    const result = await runDepositSweepTick({
      minUnits: 20_000_000n,
      listSweepable: vi.fn().mockResolvedValue([candidate()]),
      treasury: () => TREASURY,
      send,
      markSwept: vi.fn(),
      attempts: 3,
      retryDelayMs: 0,
      onFailure,
    })

    expect(send).toHaveBeenCalledTimes(3)
    expect(result).toEqual({ swept: 0, skipped: 0, failed: 1 })
    expect(onFailure).toHaveBeenCalledWith(
      expect.objectContaining({ intentId: 'plan-1' }),
      err,
      3,
    )
  })
})
