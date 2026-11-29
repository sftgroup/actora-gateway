// Actora Gateway — Keel 托管 x402 结算记账单测
// 覆盖：a2a_pay_log 幂等写入 + x402_payments 回执、重复回执不重复记账、
//       缺少 tx/payer 时跳过（不写库）。
import { describe, it, expect, vi, beforeEach } from 'vitest'

const queryMock = vi.hoisted(() => vi.fn())
const creditMock = vi.hoisted(() => vi.fn())

vi.mock('../src/lib/db', () => ({ getPool: () => ({ query: queryMock }) }))
vi.mock('../src/services/payments-bridge', () => ({ actoraPaymentStore: { credit: creditMock } }))
vi.mock('../src/services/chain-data-reader', () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}))

import { recordKeelSettlement } from '../src/services/keel-x402-ledger'
import { config } from '../src/config'
import type { AgentX402Quote } from '../src/services/agent-x402'

const BASE_USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913'
const TX = `0x${'ab'.repeat(32)}`
const PAYER = '0x79AF36755F576422559a3610D4C433D95516BfB2'

const SOL_NETWORK = 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp'
const SOL_TX = '5'.repeat(88)
const SOL_PAYER = '7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU'

const QUOTE: AgentX402Quote = {
  agentId: 1123065,
  chain: 'base',
  chainId: 8453,
  payTo: '0x1663ed8ebd398aead19fea2ee676fad4bfffbdcb',
  asset: BASE_USDC,
  decimals: 6,
  amount: 10_000n,
  priceUsdCents: 1,
}

beforeEach(() => {
  queryMock.mockReset()
  creditMock.mockReset()
  queryMock.mockResolvedValue({ rowCount: 1 })
  creditMock.mockResolvedValue(undefined)
})

describe('recordKeelSettlement', () => {
  it('首次结算：a2a_pay_log 写入（ref_id=x402:<tx>）并落 x402_payments', async () => {
    await recordKeelSettlement(QUOTE, {
      success: true,
      transaction: TX,
      payer: PAYER,
      network: 'eip155:8453',
      amount: '10000',
    })

    const [sql, params] = queryMock.mock.calls[0]
    expect(String(sql)).toContain('INSERT INTO a2a_pay_log')
    expect(String(sql)).toContain("'x402'")
    expect(String(sql)).toContain('ON CONFLICT (payer, agent_id, ref_id) DO NOTHING')
    expect(params).toEqual([
      PAYER.toLowerCase(),
      1123065,
      '10000',
      `x402:${TX}`,
      BASE_USDC,
      1,
      'base',
      TX,
      'developer',
    ])

    expect(creditMock).toHaveBeenCalledTimes(1)
    expect(creditMock).toHaveBeenCalledWith({
      reference: TX,
      payer: PAYER.toLowerCase(),
      amountWei: '10000',
      asset: BASE_USDC,
      chainId: 8453,
    })
  })

  it('同一回执重放：唯一键冲突 → 不再写回执', async () => {
    queryMock.mockResolvedValue({ rowCount: 0 })

    await recordKeelSettlement(QUOTE, { transaction: TX, payer: PAYER })

    expect(creditMock).not.toHaveBeenCalled()
  })

  it('回执缺 tx/payer → 跳过记账，不写库', async () => {
    await recordKeelSettlement(QUOTE, { transaction: '0xdead', payer: PAYER })
    await recordKeelSettlement(QUOTE, { transaction: TX })

    expect(queryMock).not.toHaveBeenCalled()
    expect(creditMock).not.toHaveBeenCalled()
  })

  it('回执 amount 非法时回退报价金额', async () => {
    await recordKeelSettlement(QUOTE, { transaction: TX, payer: PAYER, amount: 'not-a-number' })

    const [, params] = queryMock.mock.calls[0]
    expect(params[2]).toBe('10000')
  })

  it('平台代收 → collector=platform', async () => {
    await recordKeelSettlement(QUOTE, { transaction: TX, payer: PAYER }, 'platform')

    const [, params] = queryMock.mock.calls[0]
    expect(params[8]).toBe('platform')
  })

  it('Solana 回执：chain=solana + SPL mint，base58 标识原样保留', async () => {
    await recordKeelSettlement(QUOTE, {
      success: true,
      transaction: SOL_TX,
      payer: SOL_PAYER,
      network: SOL_NETWORK,
      amount: '10000',
    })

    const [, params] = queryMock.mock.calls[0]
    expect(params).toEqual([
      SOL_PAYER,
      1123065,
      '10000',
      `x402:${SOL_TX}`,
      config.keelX402SolanaUsdcMint,
      1,
      'solana',
      SOL_TX,
      'developer',
    ])
    // x402_payments.chain_id 是 EVM 链 id，Solana 不回写这张表
    expect(creditMock).not.toHaveBeenCalled()
  })

  it('Solana 网络但 tx 不是 base58 → 跳过记账', async () => {
    await recordKeelSettlement(QUOTE, {
      transaction: TX,
      payer: SOL_PAYER,
      network: SOL_NETWORK,
    })

    expect(queryMock).not.toHaveBeenCalled()
    expect(creditMock).not.toHaveBeenCalled()
  })
})
