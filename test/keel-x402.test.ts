// Actora Gateway — Keel 托管 x402 gate 单测
// 覆盖：Base USDC 挑战（extra.name/version）、平台凭证不能绕过、EIP-3009
// settle、裸 txHash 走 verify、非 Base 回退 null。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import type { Request } from 'express'
import { decodeHeader, encodeHeader } from '@keelcodes/payments'
import { config } from '../src/config'
import { authorizeKeelAgentCall, keelGateSupports } from '../src/services/keel-x402'
import type { AgentX402Quote } from '../src/services/agent-x402'

const recordMock = vi.hoisted(() => vi.fn())
vi.mock('../src/services/keel-x402-ledger', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/services/keel-x402-ledger')>()
  return { ...actual, recordKeelSettlement: recordMock }
})

const quotaMock = vi.hoisted(() => ({
  loadSettlementQuota: vi.fn(),
  reserveSettlement: vi.fn(),
  commitSettlement: vi.fn(),
  releaseSettlement: vi.fn(),
}))
vi.mock('../src/services/x402-settlement-quota', () => quotaMock)

const payeeMock = vi.hoisted(() => ({ resolveKeelPayee: vi.fn() }))
vi.mock('../src/services/x402-payee', () => payeeMock)

const limitsMock = vi.hoisted(() => ({
  checkAgentRpm: vi.fn(),
  checkTenantDailyLimit: vi.fn(),
  countRecentSettlesByPayer: vi.fn(),
}))
vi.mock('../src/services/x402-limits', () => limitsMock)

const alertMock = vi.hoisted(() => ({ sendX402Alert: vi.fn() }))
vi.mock('../src/services/x402-alerts', () => alertMock)

const QUOTA = {
  tenantId: 'tenant-1',
  included: 2000,
  used: 10,
  reserved: 0,
  remaining: 1990,
}

const BASE_USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913'
const PAY_TO = '0x1663ed8ebd398aead19fea2ee676fad4bfffbdcb'
const TX = `0x${'ab'.repeat(32)}`
const RESOURCE = 'https://actora.codes/api/v1/agents/12/call'

const SOL_NETWORK = 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp'
const SOL_PAY_TO = '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM'
const SOL_USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'
const SOL_FEE_PAYER = 'GmLPf8FZxR7LY4UAoZer3jk1pFdonL8rdZ8MaBgnxPCu'
const SOL_PAYER = '7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU'
const SOL_TX = '5'.repeat(88)

const QUOTE: AgentX402Quote = {
  agentId: 12,
  chain: 'base',
  chainId: 8453,
  payTo: '0x00000000000000000000000000000000000000bb',
  asset: BASE_USDC,
  decimals: 6,
  amount: 10_000n,
  priceUsdCents: 1,
}

function fakeReq(headers: Record<string, string> = {}): Request {
  return {
    headers,
    ip: '127.0.0.1',
    path: '/api/v1/agents/12/call',
    originalUrl: '/api/v1/agents/12/call',
  } as unknown as Request
}

const original = {
  enabled: config.keelX402Enabled,
  payTo: config.keelX402PayTo,
  service: config.keelX402ServiceName,
  url: config.keelX402PaymentsUrl,
  key: config.keelX402PaymentsKey,
  solanaPayTo: config.keelX402SolanaPayTo,
  solanaNetwork: config.keelX402SolanaNetwork,
  solanaMint: config.keelX402SolanaUsdcMint,
  solanaFeePayer: config.keelX402SolanaFeePayer,
}

beforeEach(() => {
  recordMock.mockReset()
  quotaMock.loadSettlementQuota.mockReset().mockResolvedValue(null)
  quotaMock.reserveSettlement.mockReset()
  quotaMock.commitSettlement.mockReset().mockResolvedValue(undefined)
  quotaMock.releaseSettlement.mockReset().mockResolvedValue(undefined)
  payeeMock.resolveKeelPayee.mockReset().mockResolvedValue({ source: 'tenant', payTo: PAY_TO })
  limitsMock.checkAgentRpm.mockReset().mockResolvedValue({ limited: false, count: 0, limit: 10, retryAfter: 0 })
  limitsMock.checkTenantDailyLimit.mockReset().mockResolvedValue({ limited: false, used: 0, limit: 200 })
  limitsMock.countRecentSettlesByPayer.mockReset().mockResolvedValue(0)
  alertMock.sendX402Alert.mockReset().mockResolvedValue(undefined)
  config.keelX402Enabled = true
  config.keelX402PayTo = PAY_TO
  config.keelX402ServiceName = 'actora-agent-call'
  config.keelX402PaymentsUrl = 'https://keel.test/v1/payment'
  config.keelX402PaymentsKey = ''
  config.keelX402SolanaPayTo = ''
})

afterEach(() => {
  config.keelX402Enabled = original.enabled
  config.keelX402PayTo = original.payTo
  config.keelX402ServiceName = original.service
  config.keelX402PaymentsUrl = original.url
  config.keelX402PaymentsKey = original.key
  config.keelX402SolanaPayTo = original.solanaPayTo
  config.keelX402SolanaNetwork = original.solanaNetwork
  config.keelX402SolanaUsdcMint = original.solanaMint
  config.keelX402SolanaFeePayer = original.solanaFeePayer
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('keelGateSupports', () => {
  it('只对开启后的 Base USDC 报价生效', () => {
    expect(keelGateSupports(QUOTE)).toBe(true)
    expect(keelGateSupports({ ...QUOTE, chainId: 56, chain: 'bsc' })).toBe(false)
    expect(keelGateSupports({ ...QUOTE, asset: '0x00000000000000000000000000000000000000cc' })).toBe(false)
    config.keelX402Enabled = false
    expect(keelGateSupports(QUOTE)).toBe(false)
  })
})

describe('authorizeKeelAgentCall', () => {
  it('未付款 → 402 挑战：v2 头带 Base USDC + EIP-3009 extra，body 降级 v1', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)

    const result = await authorizeKeelAgentCall(fakeReq(), QUOTE, RESOURCE)

    expect(result?.action).toBe('challenge')
    if (result?.action !== 'challenge') return
    expect(result.status).toBe(402)
    expect(fetchMock).not.toHaveBeenCalled()
    expect(recordMock).not.toHaveBeenCalled()

    const challenge = decodeHeader(result.headers['PAYMENT-REQUIRED']) as {
      x402Version: number
      resource: { url: string; serviceName: string }
      accepts: Array<{
        network: string
        asset: string
        amount: string
        payTo: string
        extra: { name: string; version: string }
      }>
    }
    expect(challenge.x402Version).toBe(2)
    expect(challenge.resource.url).toBe(RESOURCE)
    expect(challenge.resource.serviceName).toBe('actora-agent-call')
    expect(challenge.accepts[0]).toMatchObject({
      network: 'eip155:8453',
      asset: BASE_USDC,
      amount: '10000',
      payTo: PAY_TO,
      extra: { name: 'USD Coin', version: '2' },
    })

    const v1 = result.body as { x402Version: number; accepts: Array<{ maxAmountRequired: string }> }
    expect(v1.x402Version).toBe(1)
    expect(v1.accepts[0].maxAmountRequired).toBe('10000')
  })

  it('配置 Solana 收款地址 → 挑战同时下发 Base + Solana（svm.feePayer）', async () => {
    config.keelX402SolanaPayTo = SOL_PAY_TO
    config.keelX402SolanaNetwork = SOL_NETWORK
    config.keelX402SolanaUsdcMint = SOL_USDC_MINT
    config.keelX402SolanaFeePayer = SOL_FEE_PAYER
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)

    const result = await authorizeKeelAgentCall(fakeReq(), QUOTE, RESOURCE)

    expect(result?.action).toBe('challenge')
    if (result?.action !== 'challenge') return
    const challenge = decodeHeader(result.headers['PAYMENT-REQUIRED']) as {
      accepts: Array<{
        network: string
        asset: string
        amount: string
        payTo: string
        extra?: { feePayer?: string; name?: string; version?: string }
      }>
    }
    expect(challenge.accepts.map((a) => a.network)).toEqual(['eip155:8453', SOL_NETWORK])
    expect(challenge.accepts[1]).toMatchObject({
      asset: SOL_USDC_MINT,
      amount: '10000',
      payTo: SOL_PAY_TO,
      extra: { feePayer: SOL_FEE_PAYER },
    })
  })

  it('租户自有 payTo（approved）→ 挑战收款方为开发者地址，且不下发 Solana accept', async () => {
    const TENANT_PAY_TO = '0x00000000000000000000000000000000000000dd'
    payeeMock.resolveKeelPayee.mockResolvedValue({ source: 'tenant', payTo: TENANT_PAY_TO })
    config.keelX402SolanaPayTo = SOL_PAY_TO
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)

    const result = await authorizeKeelAgentCall(fakeReq(), QUOTE, RESOURCE)

    expect(result?.action).toBe('challenge')
    if (result?.action !== 'challenge') return
    const challenge = decodeHeader(result.headers['PAYMENT-REQUIRED']) as {
      accepts: Array<{ network: string; payTo: string }>
    }
    // 租户地址没有 Solana listing，只能收 Base；否则钱会打到平台 Solana 地址。
    expect(challenge.accepts).toHaveLength(1)
    expect(challenge.accepts[0]).toMatchObject({ network: 'eip155:8453', payTo: TENANT_PAY_TO })
    expect(result.payee).toEqual({ payTo: TENANT_PAY_TO, includeSolana: false })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('租户自有 payTo 结算成功 → collector=developer', async () => {
    const TENANT_PAY_TO = '0x00000000000000000000000000000000000000dd'
    payeeMock.resolveKeelPayee.mockResolvedValue({ source: 'tenant', payTo: TENANT_PAY_TO })
    quotaMock.loadSettlementQuota.mockResolvedValue(QUOTA)
    quotaMock.reserveSettlement.mockResolvedValue('res-2')
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({
          success: true,
          transaction: TX,
          payer: '0x00000000000000000000000000000000000000cc',
          network: 'eip155:8453',
          amount: '10000',
        }),
      }),
    )

    const payload = encodeHeader({ x402Version: 2, payload: { signature: '0xbeef' } })
    const result = await authorizeKeelAgentCall(fakeReq({ 'payment-signature': payload }), QUOTE, RESOURCE)

    expect(result?.action).toBe('pass')
    expect(recordMock).toHaveBeenCalledWith(QUOTE, expect.anything(), 'developer')
    expect(quotaMock.commitSettlement).toHaveBeenCalledWith(
      'res-2',
      expect.objectContaining({ payTo: TENANT_PAY_TO }),
    )
  })

  it('租户自有 payTo 未 approved → payee_not_ready，不下发挑战、不调 Keel', async () => {
    payeeMock.resolveKeelPayee.mockResolvedValue({
      source: 'not_ready',
      payTo: '0x00000000000000000000000000000000000000dd',
      status: 'pending',
    })
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)

    const result = await authorizeKeelAgentCall(fakeReq(), QUOTE, RESOURCE)

    expect(result).toEqual({
      action: 'payee_not_ready',
      payTo: '0x00000000000000000000000000000000000000dd',
      status: 'pending',
    })
    expect(fetchMock).not.toHaveBeenCalled()
    expect(quotaMock.reserveSettlement).not.toHaveBeenCalled()
  })

  it('开发者未配置收款地址 → payee_not_configured，不下发挑战、不调 Keel', async () => {
    payeeMock.resolveKeelPayee.mockResolvedValue({ source: 'not_configured' })
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)

    const result = await authorizeKeelAgentCall(fakeReq(), QUOTE, RESOURCE)

    expect(result).toEqual({ action: 'payee_not_configured' })
    expect(fetchMock).not.toHaveBeenCalled()
    expect(quotaMock.reserveSettlement).not.toHaveBeenCalled()
  })

  it('收款方解析失败（DB 异常）→ payee_unavailable，失败关闭', async () => {
    payeeMock.resolveKeelPayee.mockResolvedValue({ source: 'unavailable' })
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)

    const result = await authorizeKeelAgentCall(fakeReq(), QUOTE, RESOURCE)

    expect(result).toEqual({ action: 'payee_unavailable' })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('单 Agent RPM 超限 → rate_limited（带 retryAfter），不调 Keel', async () => {
    limitsMock.checkAgentRpm.mockResolvedValue({ limited: true, count: 10, limit: 10, retryAfter: 60 })
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)

    const result = await authorizeKeelAgentCall(fakeReq(), QUOTE, RESOURCE)

    expect(result).toEqual({ action: 'rate_limited', retryAfter: 60 })
    expect(limitsMock.checkAgentRpm).toHaveBeenCalledWith(QUOTE.agentId)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('单租户日上限 → daily_limit（不扣款、不下发挑战）', async () => {
    quotaMock.loadSettlementQuota.mockResolvedValue(QUOTA)
    limitsMock.checkTenantDailyLimit.mockResolvedValue({ limited: true, used: 200, limit: 200 })
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)

    const result = await authorizeKeelAgentCall(fakeReq(), QUOTE, RESOURCE)

    expect(result).toEqual({ action: 'daily_limit', used: 200, limit: 200 })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('伪造 Authorization / X-Api-Key 不能绕过付款', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)

    const result = await authorizeKeelAgentCall(
      fakeReq({ authorization: 'Bearer forged', 'x-api-key': 'sk_forged' }),
      QUOTE,
      RESOURCE,
    )

    expect(result?.action).toBe('challenge')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('PAYMENT-SIGNATURE（EIP-3009）→ 调 /x402/settle，成功回执', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        success: true,
        transaction: TX,
        network: 'eip155:8453',
        payer: '0x00000000000000000000000000000000000000cc',
        amount: '10000',
      }),
    })
    vi.stubGlobal('fetch', fetchMock)

    const payload = encodeHeader({
      x402Version: 2,
      scheme: 'exact',
      network: 'eip155:8453',
      payload: { signature: `0x${'11'.repeat(65)}`, authorization: { from: '0xcc' } },
    })
    const result = await authorizeKeelAgentCall(fakeReq({ 'payment-signature': payload }), QUOTE, RESOURCE)

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(url).toBe('https://keel.test/v1/payment/x402/settle')
    expect(JSON.parse(String(init.body))).toMatchObject({
      paymentPayload: payload,
      paymentRequirements: { x402Version: 2 },
    })
    expect(result?.action).toBe('pass')
    if (result?.action !== 'pass') return
    expect(decodeHeader(result.headers?.['PAYMENT-RESPONSE'])).toMatchObject({
      success: true,
      transaction: TX,
      payer: '0x00000000000000000000000000000000000000cc',
    })
    // 结算成功 → 落本地账（agent 报价 + Keel 回执）
    expect(recordMock).toHaveBeenCalledTimes(1)
    const [recordedQuote, recordedReceipt] = recordMock.mock.calls[0] as [
      AgentX402Quote,
      { transaction?: string; payer?: string; amount?: string },
    ]
    expect(recordedQuote.agentId).toBe(12)
    expect(recordedReceipt).toMatchObject({
      transaction: TX,
      payer: '0x00000000000000000000000000000000000000cc',
      amount: '10000',
    })
  })

  it('裸 X-PAYMENT txHash → 包装后走 /x402/verify', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ isValid: true, payer: '0x00000000000000000000000000000000000000dd', network: 'eip155:8453' }),
    })
    vi.stubGlobal('fetch', fetchMock)

    const result = await authorizeKeelAgentCall(fakeReq({ 'x-payment': TX }), QUOTE, RESOURCE)

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url] = fetchMock.mock.calls[0] as [string]
    expect(url).toBe('https://keel.test/v1/payment/x402/verify')
    expect(result?.action).toBe('pass')
    if (result?.action !== 'pass') return
    expect(decodeHeader(result.headers?.['PAYMENT-RESPONSE'])).toMatchObject({
      success: true,
      transaction: TX,
    })
    expect(recordMock).toHaveBeenCalledTimes(1)
  })

  it('结算失败 → 仍是 402，error 带上游原因', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: false,
        status: 402,
        json: async () => ({ success: false, errorReason: 'insufficient_funds' }),
      }),
    )

    const payload = encodeHeader({ x402Version: 2, payload: { signature: '0xdead' } })
    const result = await authorizeKeelAgentCall(fakeReq({ 'payment-signature': payload }), QUOTE, RESOURCE)

    expect(result?.action).toBe('challenge')
    if (result?.action !== 'challenge') return
    expect(result.status).toBe(402)
    expect((result.body as { error?: string }).error).toContain('insufficient_funds')
  })

  it('非 Base USDC 报价 → null（回退自研 txHash 轨）', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)

    const result = await authorizeKeelAgentCall(
      fakeReq(),
      { ...QUOTE, chainId: 56, chain: 'bsc' },
      RESOURCE,
    )

    expect(result).toBeNull()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('月度额度为 0 → quota_exhausted，不下发挑战、不调 Keel', async () => {
    quotaMock.loadSettlementQuota.mockResolvedValue({ ...QUOTA, used: 2000, remaining: 0 })
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)

    const result = await authorizeKeelAgentCall(fakeReq(), QUOTE, RESOURCE)

    expect(result).toEqual({ action: 'quota_exhausted', remaining: 0 })
    expect(fetchMock).not.toHaveBeenCalled()
    expect(quotaMock.reserveSettlement).not.toHaveBeenCalled()
    expect(recordMock).not.toHaveBeenCalled()
  })

  it('挑战阶段（无付款凭据）不预占额度', async () => {
    quotaMock.loadSettlementQuota.mockResolvedValue(QUOTA)
    vi.stubGlobal('fetch', vi.fn())

    const result = await authorizeKeelAgentCall(fakeReq(), QUOTE, RESOURCE)

    expect(result?.action).toBe('challenge')
    expect(quotaMock.reserveSettlement).not.toHaveBeenCalled()
    expect(quotaMock.commitSettlement).not.toHaveBeenCalled()
    expect(quotaMock.releaseSettlement).not.toHaveBeenCalled()
  })

  it('预占失败（并发抢完）→ quota_exhausted，不调 Keel', async () => {
    quotaMock.loadSettlementQuota.mockResolvedValue(QUOTA)
    quotaMock.reserveSettlement.mockResolvedValue(null)
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)

    const payload = encodeHeader({ x402Version: 2, payload: { signature: '0xdead' } })
    const result = await authorizeKeelAgentCall(fakeReq({ 'payment-signature': payload }), QUOTE, RESOURCE)

    expect(result).toEqual({ action: 'quota_exhausted', remaining: 0 })
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('结算成功 → 提交预占（记次 + 对账事件）', async () => {
    quotaMock.loadSettlementQuota.mockResolvedValue(QUOTA)
    quotaMock.reserveSettlement.mockResolvedValue('res-1')
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({
          success: true,
          transaction: TX,
          payer: '0x00000000000000000000000000000000000000cc',
          amount: '10000',
        }),
      }),
    )

    const payload = encodeHeader({ x402Version: 2, payload: { signature: '0xbeef' } })
    const result = await authorizeKeelAgentCall(fakeReq({ 'payment-signature': payload }), QUOTE, RESOURCE)

    expect(result?.action).toBe('pass')
    expect(quotaMock.commitSettlement).toHaveBeenCalledTimes(1)
    expect(quotaMock.commitSettlement).toHaveBeenCalledWith('res-1', {
      chain: 'base',
      txHash: TX,
      payer: '0x00000000000000000000000000000000000000cc',
      payTo: PAY_TO,
      amountWei: '10000',
    })
    expect(quotaMock.releaseSettlement).not.toHaveBeenCalled()
  })

  it('Solana 回执 → 按回执网络记 solana（base58 tx/payer 原样保留）', async () => {
    config.keelX402SolanaPayTo = SOL_PAY_TO
    quotaMock.loadSettlementQuota.mockResolvedValue(QUOTA)
    quotaMock.reserveSettlement.mockResolvedValue('res-sol')
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({
          success: true,
          transaction: SOL_TX,
          payer: SOL_PAYER,
          network: SOL_NETWORK,
          amount: '10000',
        }),
      }),
    )

    const payload = encodeHeader({ x402Version: 2, payload: { signature: '0xbeef' } })
    const result = await authorizeKeelAgentCall(fakeReq({ 'payment-signature': payload }), QUOTE, RESOURCE)

    expect(result?.action).toBe('pass')
    expect(quotaMock.commitSettlement).toHaveBeenCalledWith('res-sol', {
      chain: 'solana',
      txHash: SOL_TX,
      payer: SOL_PAYER,
      payTo: SOL_PAY_TO,
      amountWei: '10000',
    })
    expect(quotaMock.releaseSettlement).not.toHaveBeenCalled()
    expect(recordMock).toHaveBeenCalledTimes(1)
  })

  it('结算失败 → 释放预占，不扣次', async () => {
    quotaMock.loadSettlementQuota.mockResolvedValue(QUOTA)
    quotaMock.reserveSettlement.mockResolvedValue('res-2')
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: false,
        status: 402,
        json: async () => ({ success: false, errorReason: 'insufficient_funds' }),
      }),
    )

    const payload = encodeHeader({ x402Version: 2, payload: { signature: '0xbeef' } })
    const result = await authorizeKeelAgentCall(fakeReq({ 'payment-signature': payload }), QUOTE, RESOURCE)

    expect(result?.action).toBe('challenge')
    expect(quotaMock.releaseSettlement).toHaveBeenCalledWith('res-2')
    expect(quotaMock.commitSettlement).not.toHaveBeenCalled()
  })
})
