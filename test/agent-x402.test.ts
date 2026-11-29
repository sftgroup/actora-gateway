// ---------------------------------------------------------------------------
// agent-x402 —— 对外 x402 直付调用（报价 / 挑战 / 结算）
// ---------------------------------------------------------------------------
// 平台不经手资金：只校验「付款方 → 开发者 payout_address」的 USDC Transfer，
// 一笔交易只换一次调用（a2a_pay_log 以 ref_id = x402:<txHash> 幂等）。
// ---------------------------------------------------------------------------
import { beforeEach, describe, expect, it, vi } from 'vitest'

const queryMock = vi.hoisted(() => vi.fn())
const creditMock = vi.hoisted(() => vi.fn())
const isCreditRecordedMock = vi.hoisted(() => vi.fn())
const resolvePriceMock = vi.hoisted(() => vi.fn())
const payeeMock = vi.hoisted(() => vi.fn())
const usdcMock = vi.hoisted(() => vi.fn())
const readPaymentMock = vi.hoisted(() => vi.fn())

vi.mock('../src/lib/db', () => ({ getPool: () => ({ query: queryMock }) }))
vi.mock('../src/services/payments-bridge', () => ({
  actoraPaymentStore: { credit: creditMock, isCreditRecorded: isCreditRecordedMock },
}))
vi.mock('../src/services/x402-per-call-price-rm', () => ({ getPerCallPriceForPay: resolvePriceMock }))
vi.mock('../src/lib/stablecoins', () => ({ usdcFor: usdcMock }))
vi.mock('../src/services/x402-direct', () => ({ readErc20PaymentTo: readPaymentMock }))
vi.mock('../src/services/chain-data-reader', () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}))

import {
  agentX402Challenge,
  quoteAgentX402,
  settleAgentX402,
  type AgentX402Quote,
} from '../src/services/agent-x402'
import { bindAgentPayeePort } from '../src/shared/contracts'

bindAgentPayeePort({ payee: payeeMock })

const USDC = '0xusdc000000000000000000000000000000000001'
const PAYEE = '0x2222222222222222222222222222222222222222'
const PAYER = '0x3333333333333333333333333333333333333333'
const TX = `0x${'ab'.repeat(32)}`

const QUOTE: AgentX402Quote = {
  agentId: 12,
  chain: 'base',
  chainId: 8453,
  payTo: PAYEE,
  asset: USDC,
  decimals: 6,
  amount: 50000n,
  priceUsdCents: 5,
  priceVersion: '1700000000000000',
}

beforeEach(() => {
  vi.clearAllMocks()
  queryMock.mockResolvedValue({ rows: [{ '?column?': 1 }], rowCount: 1 })
  resolvePriceMock.mockResolvedValue({ ok: true, cents: 5, priceVersion: '1700000000000000' })
  payeeMock.mockResolvedValue({ payTo: PAYEE, source: 'configured' })
  usdcMock.mockReturnValue({ address: USDC, decimals: 6, symbol: 'USDC' })
  isCreditRecordedMock.mockResolvedValue(false)
  creditMock.mockResolvedValue(undefined)
})

describe('quoteAgentX402', () => {
  it('把美分单价折算成该链 USDC 最小单位', async () => {
    const result = await quoteAgentX402(12, 'base')

    expect(result).toEqual({ ok: true, quote: QUOTE })
    expect(resolvePriceMock).toHaveBeenCalledWith('base', 12)
  })

  it('BSC / Ethereum 不提供 x402 → X402_CHAIN_UNSUPPORTED（不查库）', async () => {
    await expect(quoteAgentX402(12, 'bsc')).resolves.toMatchObject({
      ok: false,
      code: 'X402_CHAIN_UNSUPPORTED',
    })
    await expect(quoteAgentX402(12, 'ethereum')).resolves.toMatchObject({
      ok: false,
      code: 'X402_CHAIN_UNSUPPORTED',
    })
    expect(queryMock).not.toHaveBeenCalled()
  })

  it('Agent 不存在 → AGENT_NOT_FOUND（不生成 402）', async () => {
    queryMock.mockResolvedValue({ rows: [] })

    await expect(quoteAgentX402(12, 'base')).resolves.toMatchObject({ ok: false, code: 'AGENT_NOT_FOUND' })
    expect(resolvePriceMock).not.toHaveBeenCalled()
  })

  it('没有按次价 → PER_CALL_PRICE_NOT_CONFIGURED', async () => {
    resolvePriceMock.mockResolvedValue({ ok: false, reason: 'missing' })

    await expect(quoteAgentX402(12, 'base')).resolves.toMatchObject({
      ok: false,
      code: 'PER_CALL_PRICE_NOT_CONFIGURED',
    })
    expect(payeeMock).not.toHaveBeenCalled()
  })

  it('定价副本 stale / error → 沿用 PER_CALL_PRICE_NOT_CONFIGURED（不生成 402）', async () => {
    for (const reason of ['stale', 'error']) {
      resolvePriceMock.mockResolvedValue({ ok: false, reason })

      await expect(quoteAgentX402(12, 'base')).resolves.toMatchObject({
        ok: false,
        code: 'PER_CALL_PRICE_NOT_CONFIGURED',
        message: 'Agent #12 未设置按次价（需开发者按 USDC 定价）',
      })
    }
    expect(payeeMock).not.toHaveBeenCalled()
  })

  it('未配置 USDC → USDC_NOT_CONFIGURED', async () => {
    usdcMock.mockImplementation(() => {
      throw new Error('USDC address is not configured')
    })

    await expect(quoteAgentX402(12, 'base')).resolves.toMatchObject({ ok: false, code: 'USDC_NOT_CONFIGURED' })
  })

  it('未配置 payout_address → PAYOUT_NOT_CONFIGURED（绝不回落到平台账户）', async () => {
    payeeMock.mockResolvedValue(null)

    await expect(quoteAgentX402(12, 'base')).resolves.toMatchObject({ ok: false, code: 'PAYOUT_NOT_CONFIGURED' })
  })

  it('不支持的链直接拒绝，不查库', async () => {
    await expect(quoteAgentX402(12, 'sepolia')).resolves.toMatchObject({ ok: false, code: 'UNSUPPORTED_CHAIN' })
    expect(queryMock).not.toHaveBeenCalled()
  })
})

describe('agentX402Challenge', () => {
  it('只给 USDC exact 一条 accept，payTo 是开发者收款地址', () => {
    const challenge = agentX402Challenge(QUOTE, 'https://actora.codes/mcp?agentId=12')

    expect(challenge).toEqual({
      x402Version: 2,
      resource: { url: 'https://actora.codes/mcp?agentId=12' },
      accepts: [
        {
          scheme: 'exact',
          network: 'eip155:8453',
          amount: '50000',
          asset: USDC,
          payTo: PAYEE,
          maxTimeoutSeconds: 300,
        },
      ],
    })
  })
})

describe('settleAgentX402', () => {
  it('非交易哈希 → PAYMENT_INVALID，不读链', async () => {
    await expect(settleAgentX402('not-a-tx', QUOTE)).resolves.toMatchObject({
      ok: false,
      code: 'PAYMENT_INVALID',
    })
    expect(readPaymentMock).not.toHaveBeenCalled()
  })

  it('已消费的回执 → PAYMENT_TX_USED', async () => {
    isCreditRecordedMock.mockResolvedValue(true)

    await expect(settleAgentX402(TX, QUOTE)).resolves.toMatchObject({ ok: false, code: 'PAYMENT_TX_USED' })
    expect(readPaymentMock).not.toHaveBeenCalled()
  })

  it('链上找不到足额 Transfer → PAYMENT_INVALID', async () => {
    readPaymentMock.mockResolvedValue(null)

    await expect(settleAgentX402(TX, QUOTE)).resolves.toMatchObject({ ok: false, code: 'PAYMENT_INVALID' })
    expect(queryMock).not.toHaveBeenCalled()
  })

  it('a2a_pay_log 冲突（并发重放）→ PAYMENT_TX_USED 且不落回执', async () => {
    readPaymentMock.mockResolvedValue({ payer: PAYER, amount: 50000n })
    queryMock.mockResolvedValue({ rows: [], rowCount: 0 })

    await expect(settleAgentX402(TX, QUOTE)).resolves.toMatchObject({ ok: false, code: 'PAYMENT_TX_USED' })
    expect(creditMock).not.toHaveBeenCalled()
  })

  it('成功：按 rail=x402 记审计并落幂等回执', async () => {
    readPaymentMock.mockResolvedValue({ payer: PAYER, amount: 50000n })

    await expect(settleAgentX402(TX, QUOTE)).resolves.toEqual({
      ok: true,
      payer: PAYER,
      amount: 50000n,
      refId: `x402:${TX}`,
    })

    expect(readPaymentMock).toHaveBeenCalledWith(TX, 'base', USDC, PAYEE, 50000n)
    const [sql, params] = queryMock.mock.calls[0]
    expect(String(sql)).toContain('a2a_pay_log')
    expect(String(sql)).toContain('ON CONFLICT')
    expect(params).toEqual([PAYER, 12, '50000', `x402:${TX}`, USDC, 5, 'base', TX])
    expect(creditMock).toHaveBeenCalledWith({
      reference: TX,
      payer: PAYER,
      amountWei: '50000',
      asset: USDC,
      chainId: 8453,
    })
  })
})
