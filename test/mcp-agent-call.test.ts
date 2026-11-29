import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest'
import jwt from 'jsonwebtoken'

const accessMock = vi.hoisted(() => vi.fn())
const freeMock = vi.hoisted(() => vi.fn())
const llmMock = vi.hoisted(() => vi.fn())
const dailyCapMock = vi.hoisted(() => vi.fn())
const quotaMock = vi.hoisted(() => vi.fn())
const limitsMock = vi.hoisted(() => vi.fn())
const billMock = vi.hoisted(() => vi.fn())
const recordUsageMock = vi.hoisted(() => vi.fn())
const resolveAccessMock = vi.hoisted(() => vi.fn())
const streamRunMock = vi.hoisted(() => vi.fn())
const quoteMock = vi.hoisted(() => vi.fn())
const settleMock = vi.hoisted(() => vi.fn())
const subAccessMock = vi.hoisted(() => vi.fn())

vi.mock('../src/services/agent-access-pay', () => ({ canAccessAgentOrPay: accessMock }))
vi.mock('../src/services/free-agent', () => ({ isFreeAgent: freeMock }))
vi.mock('../src/services/agent-llm', () => ({
  resolveAgentLlm: llmMock,
  checkAgentPlatformDailyCap: dailyCapMock,
}))
vi.mock('../src/services/tenant-quota', () => ({
  checkTenantQuota: quotaMock,
  readTenantQuotaLimits: limitsMock,
}))
vi.mock('../src/services/token-credits', () => ({ billPlatformTokens: billMock }))
vi.mock('../src/services/usage', () => ({ recordUsage: recordUsageMock }))
// 保留真实的 actora402Challenge（挑战结构由 agent-x402.test.ts 覆盖），
// 只替换需要读库 / 读链的 quote 与 settle。
vi.mock('../src/services/agent-x402', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/services/agent-x402')>()
  return { ...actual, quoteActora402: quoteMock, settleActora402: settleMock }
})
vi.mock('../src/services/agent-access', () => ({
  resolveAgentAccess: resolveAccessMock,
  listOwnedAgentIds: vi.fn().mockResolvedValue([]),
}))
vi.mock('../src/services/subscription-access', () => ({
  hasSubscriptionAccess: subAccessMock,
}))
vi.mock('../src/services/conversation-proxy', () => ({
  getConversationProxy: () => ({ streamRun: streamRunMock }),
}))
vi.mock('../src/lib/db', () => ({
  getPool: () => ({ query: vi.fn().mockResolvedValue({ rows: [] }) }),
}))

import { config } from '../src/config'
import { executeToolCall } from '../src/domains/dev-ecosystem/services/mcp-executor'
import { MCP_TOOLS, PLATFORM_TOOL_NAMES, toolHintsFor } from '../src/routes/mcp-tools'

const WALLET = '0xabc0000000000000000000000000000000000001'
const TOKEN = jwt.sign({ tenantId: 't-1', walletAddress: WALLET }, config.jwtSecret, { expiresIn: 3600 })

const PAYMENT = {
  payTo: '0xdef0000000000000000000000000000000000002',
  priceWei: '50000',
  token: '0xusdc000000000000000000000000000000000001',
  tokenSymbol: 'USDC' as const,
  tokenDecimals: 6,
  priceUsdCents: 5,
}

const X402_QUOTE = {
  agentId: 12,
  chain: 'bsc' as const,
  chainId: 56,
  payTo: PAYMENT.payTo,
  asset: PAYMENT.token,
  decimals: 6,
  amount: 50000n,
  priceUsdCents: 5,
}

const TX = `0x${'ab'.repeat(32)}`

const OWNER_KEY = {
  apiKey: 'owner-llm-key',
  endpoint: 'https://llm.example/v1',
  model: 'gpt-4o',
}

const PLATFORM_LLM = {
  mode: 'platform' as const,
  ownerTenantId: 'owner-tenant-1',
  ownerWallet: '0xowner0000000000000000000000000000000009',
  model: null,
  dailyLimit: 500,
}

beforeEach(() => {
  accessMock.mockReset()
  freeMock.mockReset()
  freeMock.mockResolvedValue(false)
  llmMock.mockReset()
  llmMock.mockResolvedValue({ mode: 'byok', key: OWNER_KEY })
  dailyCapMock.mockReset()
  dailyCapMock.mockResolvedValue(null)
  quotaMock.mockReset()
  quotaMock.mockResolvedValue(null)
  limitsMock.mockReset()
  limitsMock.mockResolvedValue({ quotaDaily: 1_000_000, quotaMonthly: 30_000_000 })
  billMock.mockReset()
  recordUsageMock.mockReset()
  resolveAccessMock.mockReset()
  resolveAccessMock.mockResolvedValue({ chain: 'bsc', granted: false })
  streamRunMock.mockReset()
  quoteMock.mockReset()
  quoteMock.mockResolvedValue({ ok: true, quote: X402_QUOTE })
  settleMock.mockReset()
  subAccessMock.mockReset()
  subAccessMock.mockResolvedValue(false)
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('actora_agent_call — 工具声明', () => {
  it('is registered as a platform write tool in the MCP inventory', () => {
    expect(MCP_TOOLS.some((t) => t.name === 'actora_agent_call')).toBe(true)
    expect(PLATFORM_TOOL_NAMES.has('actora_agent_call')).toBe(true)
    expect(toolHintsFor('actora_agent_call')).toMatchObject({ readOnly: false, destructive: false })
  })
})

describe('actora_agent_call — 入参校验', () => {
  it('requires a positive agentId and a non-empty input', async () => {
    const missingId = (await executeToolCall('actora_agent_call', { input: 'hi', access_token: TOKEN })) as any
    expect(missingId.error).toContain('agentId')

    const missingInput = (await executeToolCall('actora_agent_call', { agentId: 12, access_token: TOKEN })) as any
    expect(missingInput.error).toContain('input')
  })

  it('returns an x402 402 challenge when a guest calls a paid agent', async () => {
    const challenge = (await executeToolCall('actora_agent_call', { agentId: 12, input: 'hi' })) as any

    expect(challenge.error).toBe('payment_required')
    expect(challenge.identityLevel).toBe('L0')
    expect(challenge.authorizeUrl).toBe(`${config.oauthIssuer}/marketplace/agent/12`)
    expect(challenge.instructions).toContain('payment_tx')

    expect(challenge.x402).toMatchObject({
      x402Version: 2,
      resource: { url: `${config.oauthIssuer}/mcp?agentId=12` },
    })
    expect(challenge.x402.accepts).toEqual([
      {
        scheme: 'exact',
        network: 'eip155:56',
        amount: '50000',
        asset: X402_QUOTE.asset,
        payTo: X402_QUOTE.payTo,
        maxTimeoutSeconds: 300,
      },
    ])
    expect(challenge.paymentRequired).toMatchObject({
      agentId: 12,
      chain: 'BSC',
      network: 'eip155:56',
      payTo: X402_QUOTE.payTo,
      tokenSymbol: 'USDC',
      tokenDecimals: 6,
      amountWei: '50000',
      priceUsdCents: 5,
    })
    expect(accessMock).not.toHaveBeenCalled()
  })

  it('reports the chain where the agent actually exists, not the caller hint', async () => {
    resolveAccessMock.mockResolvedValue({ chain: 'ethereum', granted: false })

    const result = (await executeToolCall('actora_agent_call', {
      agentId: 12,
      input: 'hi',
      chain: 'base',
    })) as any

    expect(result.error).toBe('payment_required')
    expect(result.chain).toBe('Ethereum')
  })

  it('maps quote failures to stable error codes', async () => {
    quoteMock.mockResolvedValue({
      ok: false,
      code: 'PER_CALL_PRICE_NOT_CONFIGURED',
      message: 'Agent #12 未设置按次价（需开发者按 USDC 定价）',
    })

    const result = (await executeToolCall('actora_agent_call', { agentId: 12, input: 'hi' })) as any
    expect(result.error).toBe('per_call_price_not_configured')
    expect(result.x402).toBeUndefined()
  })

  it('rejects an invalid access_token', async () => {
    const invalid = (await executeToolCall('actora_agent_call', {
      agentId: 12,
      input: 'hi',
      access_token: 'not-a-jwt',
    })) as any
    expect(invalid.error).toBe('access_token is invalid or expired')
    expect(accessMock).not.toHaveBeenCalled()
  })
})

describe('actora_agent_call — L0 免费口径', () => {
  it('runs a free agent for a guest without access_token', async () => {
    freeMock.mockResolvedValue(true)
    streamRunMock.mockResolvedValue(
      new Response('data: {"type":"text","content":"hi guest"}\n\n', { status: 200 })
    )

    const result = (await executeToolCall(
      'actora_agent_call',
      { agentId: 12, input: 'hello' },
      { clientIp: '1.2.3.4' }
    )) as any

    expect(result).toMatchObject({ agentId: 12, payment: 'free', identityLevel: 'L0', reply: 'hi guest' })
    expect(accessMock).not.toHaveBeenCalled()
    expect(streamRunMock).toHaveBeenCalledWith({
      agentId: 12,
      message: 'hello',
      tenantAddress: 'guest',
      chain: 'bsc',
      headerApiKey: OWNER_KEY.apiKey,
      headerEndpoint: OWNER_KEY.endpoint,
      headerModel: OWNER_KEY.model,
    })
  })

  it('rate limits guests to 10 calls per minute per IP', async () => {
    freeMock.mockResolvedValue(true)
    // 每次都要新建 Response：body 只能被读一次。
    streamRunMock.mockImplementation(async () =>
      new Response('data: {"type":"text","content":"ok"}\n\n', { status: 200 })
    )

    for (let i = 0; i < 10; i += 1) {
      const ok = (await executeToolCall(
        'actora_agent_call',
        { agentId: 12, input: 'hi' },
        { clientIp: '203.0.113.77' }
      )) as any
      expect(ok.error).toBeUndefined()
    }

    const limited = (await executeToolCall(
      'actora_agent_call',
      { agentId: 12, input: 'hi' },
      { clientIp: '203.0.113.77' }
    )) as any

    expect(limited.error).toBe('rate_limited')
    expect(limited.identityLevel).toBe('L0')
    expect(limited.retryAfter).toBeGreaterThan(0)
    expect(streamRunMock).toHaveBeenCalledTimes(10)
  })

  it('skips payment checks for a signed-in caller on a free agent', async () => {
    freeMock.mockResolvedValue(true)
    const fetchMock = vi.fn().mockResolvedValue(
      new Response('data: {"type":"text","content":"ok"}\n\n', { status: 200 })
    )
    vi.stubGlobal('fetch', fetchMock)

    const result = (await executeToolCall('actora_agent_call', {
      agentId: 12,
      input: 'hi',
      access_token: TOKEN,
    })) as any

    expect(result).toMatchObject({ payment: 'free', amountWei: '0', reply: 'ok' })
    expect(accessMock).not.toHaveBeenCalled()
    expect(String(fetchMock.mock.calls[0][0])).toContain('/agent/runs')
  })
})

describe('actora_agent_call — 平台 LLM 兜底未开启时拒绝游客', () => {
  it('rejects a guest free-agent call when the developer has no LLM key', async () => {
    freeMock.mockResolvedValue(true)
    llmMock.mockResolvedValue({ mode: 'none', reason: 'no_key' })

    const result = (await executeToolCall(
      'actora_agent_call',
      { agentId: 12, input: 'hello' },
      { clientIp: '198.51.100.9' }
    )) as any

    expect(result.error).toBe('developer_llm_key_required')
    expect(result.identityLevel).toBe('L0')
    expect(result.authorizeUrl).toBe(`${config.oauthIssuer}/marketplace/agent/12`)
    expect(result.developerActionUrl).toBe(`${config.oauthIssuer}/user/settings`)
    expect(streamRunMock).not.toHaveBeenCalled()
    expect(quoteMock).not.toHaveBeenCalled()
  })

  it('rejects before issuing the x402 challenge when the developer has no LLM key', async () => {
    llmMock.mockResolvedValue({ mode: 'none', reason: 'no_key' })

    const result = (await executeToolCall('actora_agent_call', { agentId: 12, input: 'hello' })) as any

    expect(result.error).toBe('developer_llm_key_required')
    expect(result.x402).toBeUndefined()
    expect(quoteMock).not.toHaveBeenCalled()
    expect(settleMock).not.toHaveBeenCalled()
  })

  it('does not require the developer key for a signed-in caller', async () => {
    freeMock.mockResolvedValue(true)
    llmMock.mockResolvedValue({ mode: 'none', reason: 'no_key' })
    const fetchMock = vi.fn().mockResolvedValue(
      new Response('data: {"type":"text","content":"ok"}\n\n', { status: 200 })
    )
    vi.stubGlobal('fetch', fetchMock)

    const result = (await executeToolCall('actora_agent_call', {
      agentId: 12,
      input: 'hi',
      access_token: TOKEN,
    })) as any

    expect(result).toMatchObject({ payment: 'free', reply: 'ok' })
    expect(llmMock).not.toHaveBeenCalled()
  })
})

describe('actora_agent_call — 无钱包订阅者（X-Api-Key）', () => {
  const CALLER = 'stripe:abcdef0123456789abcdef0123456789abcdef01'
  const API_KEY_TENANT = {
    id: 'tenant-stripe-1',
    walletAddress: CALLER,
    planId: '',
    planSlug: 'free',
    quotaDaily: 0,
  }

  it('runs a free agent under the caller identity when there is no platform plan', async () => {
    freeMock.mockResolvedValue(true)
    streamRunMock.mockResolvedValue(
      new Response('data: {"type":"text","content":"hi api key"}\n\n', { status: 200 })
    )

    const result = (await executeToolCall(
      'actora_agent_call',
      { agentId: 12, input: 'hello' },
      { apiKeyTenant: API_KEY_TENANT }
    )) as any

    expect(result).toMatchObject({
      agentId: 12,
      payment: 'free',
      identityLevel: 'api_key',
      reply: 'hi api key',
    })
    expect(streamRunMock).toHaveBeenCalledWith({
      agentId: 12,
      message: 'hello',
      tenantAddress: CALLER,
      chain: 'bsc',
      headerApiKey: OWNER_KEY.apiKey,
      headerEndpoint: OWNER_KEY.endpoint,
      headerModel: OWNER_KEY.model,
    })
  })

  it('rejects when the tenant has no plan and the developer has no default LLM key', async () => {
    llmMock.mockResolvedValue({ mode: 'none', reason: 'no_key' })

    const result = (await executeToolCall(
      'actora_agent_call',
      { agentId: 12, input: 'hello' },
      { apiKeyTenant: API_KEY_TENANT }
    )) as any

    expect(result.error).toBe('developer_llm_key_required')
    expect(result.identityLevel).toBe('api_key')
    expect(streamRunMock).not.toHaveBeenCalled()
  })

  it('requires an active subscription for a paid agent', async () => {
    subAccessMock.mockResolvedValue(false)

    const result = (await executeToolCall(
      'actora_agent_call',
      { agentId: 12, input: 'hello' },
      { apiKeyTenant: API_KEY_TENANT }
    )) as any

    expect(result.error).toBe('subscription_required')
    expect(result.identityLevel).toBe('api_key')
    expect(subAccessMock).toHaveBeenCalledWith(CALLER, 12, 'bsc')
    expect(quoteMock).not.toHaveBeenCalled()
    expect(streamRunMock).not.toHaveBeenCalled()
  })

  it('routes through the platform LLM when the tenant holds a platform plan', async () => {
    subAccessMock.mockResolvedValue(true)
    const fetchMock = vi.fn().mockResolvedValue(
      new Response('data: {"type":"text","content":"plan reply"}\n\n', { status: 200 })
    )
    vi.stubGlobal('fetch', fetchMock)

    const result = (await executeToolCall(
      'actora_agent_call',
      { agentId: 12, input: 'hello' },
      { apiKeyTenant: { ...API_KEY_TENANT, planId: 'pro' } }
    )) as any

    expect(result).toMatchObject({
      agentId: 12,
      payment: 'subscription',
      identityLevel: 'api_key',
      reply: 'plan reply',
    })
    expect(String(fetchMock.mock.calls[0][0])).toContain('/agent/runs')
    expect(streamRunMock).not.toHaveBeenCalled()
  })
})

describe('actora_agent_call — 平台自营 Agent（central / 负 ID）', () => {
  const CENTRAL_ID = -2
  const PAYMENT_PAGE = () => `${config.oauthIssuer}/pay/mcp?agent=${CENTRAL_ID}`
  const TENANT = {
    id: 'tenant-plan-1',
    walletAddress: 'stripe:abcdef0123456789abcdef0123456789abcdef01',
    planId: '',
    planSlug: 'free',
    quotaDaily: 0,
  }

  it('guides a guest to the payment page instead of issuing an x402 challenge', async () => {
    const result = (await executeToolCall('actora_agent_call', { agentId: CENTRAL_ID, input: 'hi' })) as any

    expect(result).toMatchObject({
      error: 'platform_plan_required',
      identityLevel: 'L0',
      agentId: CENTRAL_ID,
      chain: 'central',
      paymentPageUrl: PAYMENT_PAGE(),
    })
    // 平台自营 Agent 不走按次 x402，也不执行 Agent。
    expect(result.x402).toBeUndefined()
    expect(quoteMock).not.toHaveBeenCalled()
    expect(freeMock).not.toHaveBeenCalled()
    expect(streamRunMock).not.toHaveBeenCalled()
  })

  it('guides a Free-plan API key to upgrade', async () => {
    const result = (await executeToolCall(
      'actora_agent_call',
      { agentId: CENTRAL_ID, input: 'hi' },
      { apiKeyTenant: TENANT }
    )) as any

    expect(result).toMatchObject({
      error: 'platform_plan_required',
      identityLevel: 'api_key',
      chain: 'central',
      currentPlan: 'free',
      paymentPageUrl: PAYMENT_PAGE(),
    })
    expect(streamRunMock).not.toHaveBeenCalled()
  })

  it('runs the platform agent for a paid-plan API key', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response('data: {"type":"text","content":"plan reply"}\n\n', { status: 200 })
    )
    vi.stubGlobal('fetch', fetchMock)

    const result = (await executeToolCall(
      'actora_agent_call',
      { agentId: CENTRAL_ID, input: 'hello' },
      { apiKeyTenant: { ...TENANT, planId: 'pro', planSlug: 'pro' } }
    )) as any

    expect(result).toMatchObject({
      agentId: CENTRAL_ID,
      chain: 'central',
      payment: 'plan',
      identityLevel: 'api_key',
      reply: 'plan reply',
    })
    const [url, init] = fetchMock.mock.calls[0]
    expect(String(url)).toContain('/agent/runs')
    const auth = (init as any).headers.Authorization as string
    expect(auth).toMatch(/^Bearer /)
    expect(jwt.verify(auth.slice(7), config.jwtSecret)).toMatchObject({ tenantId: TENANT.id })
    expect(JSON.parse(String((init as any).body))).toMatchObject({ message: 'hello', agentId: CENTRAL_ID })
    // 平台自营 Agent 不读开发者 BYOK，也不查订阅。
    expect(llmMock).not.toHaveBeenCalled()
    expect(subAccessMock).not.toHaveBeenCalled()
  })

  it('lets a signed-in caller run the platform agent with their own token', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response('data: {"type":"text","content":"jwt reply"}\n\n', { status: 200 })
    )
    vi.stubGlobal('fetch', fetchMock)

    const result = (await executeToolCall('actora_agent_call', {
      agentId: CENTRAL_ID,
      input: 'hi',
      access_token: TOKEN,
    })) as any

    expect(result).toMatchObject({
      agentId: CENTRAL_ID,
      chain: 'central',
      payment: 'plan',
      identityLevel: 'jwt',
      reply: 'jwt reply',
    })
    const [, init] = fetchMock.mock.calls[0]
    expect((init as any).headers.Authorization).toBe(`Bearer ${TOKEN}`)
    expect(quoteMock).not.toHaveBeenCalled()
    expect(streamRunMock).not.toHaveBeenCalled()
  })
})

describe('actora_agent_call — P6 平台 LLM 兜底', () => {
  const PLATFORM_STREAM = () =>
    new Response(
      'data: {"type":"text","content":"platform reply"}\n\n' +
        'data: {"type":"done","usage":{"promptTokens":10,"completionTokens":5,"totalTokens":15},' +
        '"llmSource":"platform","model":"gpt-4o-mini","toolCalls":0}\n\n',
      { status: 200 }
    )

  it('runs a free agent on the platform key and bills the owner tenant', async () => {
    freeMock.mockResolvedValue(true)
    llmMock.mockResolvedValue(PLATFORM_LLM)
    streamRunMock.mockResolvedValue(PLATFORM_STREAM())

    const result = (await executeToolCall(
      'actora_agent_call',
      { agentId: 12, input: 'hello' },
      { clientIp: '198.51.100.31' }
    )) as any

    expect(result).toMatchObject({ agentId: 12, payment: 'free', reply: 'platform reply' })
    expect(streamRunMock).toHaveBeenCalledWith({
      agentId: 12,
      message: 'hello',
      tenantAddress: PLATFORM_LLM.ownerWallet,
      chain: 'bsc',
      headerModel: undefined,
    })
    expect(billMock).toHaveBeenCalledWith(PLATFORM_LLM.ownerTenantId, 15)
    expect(recordUsageMock).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: PLATFORM_LLM.ownerTenantId,
        keySource: 'platform_agent',
        agentId: 12,
        tokensTotal: 15,
        model: 'gpt-4o-mini',
      })
    )
  })

  it('checks the owner quota before issuing the x402 challenge', async () => {
    llmMock.mockResolvedValue(PLATFORM_LLM)
    quotaMock.mockResolvedValue({ limitType: 'monthly_quota', limit: 3_000_000, used: 3_000_000 })

    const result = (await executeToolCall('actora_agent_call', { agentId: 12, input: 'hello' })) as any

    expect(result.error).toBe('agent_platform_quota_exhausted')
    expect(result.identityLevel).toBe('L0')
    expect(quoteMock).not.toHaveBeenCalled()
    expect(settleMock).not.toHaveBeenCalled()
    expect(streamRunMock).not.toHaveBeenCalled()
  })

  it('blocks at the agent daily platform cap', async () => {
    llmMock.mockResolvedValue(PLATFORM_LLM)
    dailyCapMock.mockResolvedValue({ used: 500, limit: 500 })

    const result = (await executeToolCall('actora_agent_call', { agentId: 12, input: 'hello' })) as any

    expect(result.error).toBe('agent_platform_daily_limit_exceeded')
    expect(quoteMock).not.toHaveBeenCalled()
    expect(streamRunMock).not.toHaveBeenCalled()
  })

  it('settles the x402 payment, then runs and bills on the platform LLM', async () => {
    llmMock.mockResolvedValue(PLATFORM_LLM)
    settleMock.mockResolvedValue({ ok: true, payer: '0xpayer', amount: 50000n, refId: `x402:${TX}` })
    streamRunMock.mockResolvedValue(PLATFORM_STREAM())

    const result = (await executeToolCall('actora_agent_call', {
      agentId: 12,
      input: 'hello',
      payment_tx: TX,
    })) as any

    expect(result).toMatchObject({ payment: 'x402', amountWei: '50000', reply: 'platform reply' })
    expect(billMock).toHaveBeenCalledWith(PLATFORM_LLM.ownerTenantId, 15)
    expect(streamRunMock.mock.calls[0][0]).toMatchObject({
      tenantAddress: PLATFORM_LLM.ownerWallet,
    })
    expect(streamRunMock.mock.calls[0][0].headerApiKey).toBeUndefined()
  })
})

describe('actora_agent_call — Keel gate（MCP）', () => {
  const BASE_QUOTE = {
    ...X402_QUOTE,
    chain: 'base' as const,
    chainId: 8453,
    asset: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913',
  }
  const SOL_PAY_TO = '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM'

  afterEach(() => {
    config.keelX402SolanaPayTo = ''
  })

  it('challenge → paymentRequired.accepts 同时给出 Base 与 Solana', async () => {
    quoteMock.mockResolvedValue({ ok: true, quote: BASE_QUOTE })
    config.keelX402SolanaPayTo = SOL_PAY_TO
    const gate = vi.fn().mockResolvedValue({
      action: 'challenge',
      status: 402,
      headers: { 'PAYMENT-REQUIRED': 'v2-challenge' },
      body: { x402Version: 1, accepts: [] },
    })

    const result = (await executeToolCall(
      'actora_agent_call',
      { agentId: 12, input: 'hi' },
      { paymentGate: gate, resourceUrl: 'https://actora.codes/mcp' }
    )) as any

    expect(gate).toHaveBeenCalledWith(BASE_QUOTE, 'https://actora.codes/mcp')
    expect(result.error).toBe('payment_required')
    expect(result.keelGate).toMatchObject({ action: 'challenge', status: 402 })
    expect((result.paymentRequired.accepts as any[]).map((a) => a.network)).toEqual([
      'eip155:8453',
      'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp',
    ])
  })

  it('quota_exhausted → x402_settlement_quota_exhausted，不执行 Agent', async () => {
    const gate = vi.fn().mockResolvedValue({ action: 'quota_exhausted', remaining: 0 })

    const result = (await executeToolCall(
      'actora_agent_call',
      { agentId: 12, input: 'hi' },
      { paymentGate: gate }
    )) as any

    expect(result.error).toBe('x402_settlement_quota_exhausted')
    expect(streamRunMock).not.toHaveBeenCalled()
  })

  it('pass → 透传 Keel 回执头并执行 Agent', async () => {
    const gate = vi.fn().mockResolvedValue({
      action: 'pass',
      headers: { 'PAYMENT-RESPONSE': 'receipt' },
    })
    streamRunMock.mockImplementation(async () =>
      new Response('data: {"type":"text","content":"paid reply"}\n\n', { status: 200 })
    )

    const result = (await executeToolCall(
      'actora_agent_call',
      { agentId: 12, input: 'hi' },
      { paymentGate: gate }
    )) as any

    expect(result).toMatchObject({
      payment: 'x402',
      keelReceiptHeaders: { 'PAYMENT-RESPONSE': 'receipt' },
      reply: 'paid reply',
    })
  })
})

describe('actora_agent_call — x402 直付重试', () => {
  beforeEach(() => {
    // 每次新建 Response：body 只能被读一次。
    streamRunMock.mockImplementation(async () =>
      new Response('data: {"type":"text","content":"paid reply"}\n\n', { status: 200 })
    )
  })

  it('executes the agent after settling the txHash passed as payment_tx', async () => {
    settleMock.mockResolvedValue({ ok: true, payer: '0xpayer', amount: 50000n, refId: `x402:${TX}` })

    const result = (await executeToolCall('actora_agent_call', {
      agentId: 12,
      input: 'hi',
      payment_tx: TX,
    })) as any

    expect(settleMock).toHaveBeenCalledWith(TX, expect.objectContaining({ agentId: 12, chain: 'bsc' }))
    expect(result).toMatchObject({
      agentId: 12,
      chain: 'BSC',
      payment: 'x402',
      identityLevel: 'L0',
      amountWei: '50000',
      payer: '0xpayer',
      txHash: TX,
      refId: `x402:${TX}`,
      reply: 'paid reply',
    })
    expect(streamRunMock).toHaveBeenCalledWith({
      agentId: 12,
      message: 'hi',
      tenantAddress: 'guest',
      chain: 'bsc',
      headerApiKey: OWNER_KEY.apiKey,
      headerEndpoint: OWNER_KEY.endpoint,
      headerModel: OWNER_KEY.model,
    })
  })

  it('accepts the txHash from the X-PAYMENT header context', async () => {
    settleMock.mockResolvedValue({ ok: true, payer: '0xpayer', amount: 50000n, refId: `x402:${TX}` })

    const result = (await executeToolCall(
      'actora_agent_call',
      { agentId: 12, input: 'hi' },
      { clientIp: '1.2.3.4', paymentTx: TX }
    )) as any

    expect(settleMock).toHaveBeenCalledWith(TX, expect.objectContaining({ agentId: 12 }))
    expect(result.payment).toBe('x402')
  })

  it('refuses a replayed transaction', async () => {
    settleMock.mockResolvedValue({
      ok: false,
      code: 'PAYMENT_TX_USED',
      message: 'This payment transaction was already used',
    })

    const result = (await executeToolCall('actora_agent_call', {
      agentId: 12,
      input: 'hi',
      payment_tx: TX,
    })) as any

    expect(result.error).toBe('payment_tx_used')
    expect(result.retryHint).toContain('new USDC transfer')
    expect(streamRunMock).not.toHaveBeenCalled()
  })
})

describe('actora_agent_call — 付费要求', () => {
  it('returns a paymentRequired payload with an authorizeUrl when no session exists', async () => {
    accessMock.mockResolvedValue({
      allowed: false,
      mode: 'denied',
      amountWei: '0',
      insufficient: true,
      payment: PAYMENT,
      reason: '未授权：请先创建受花费策略约束的 session key',
      spendCode: 'NO_SESSION_AUTH',
    })

    const result = (await executeToolCall('actora_agent_call', {
      agentId: 12,
      input: 'summarize this',
      refId: 'ref-1',
      access_token: TOKEN,
    })) as any

    expect(result.error).toBe('payment_required')
    expect(result.paymentRequired).toMatchObject({
      reason: 'no_spend_session',
      agentId: 12,
      refId: 'ref-1',
      network: 'bsc',
      payTo: PAYMENT.payTo,
      tokenSymbol: 'USDC',
      priceUsdCents: 5,
      spendCode: 'NO_SESSION_AUTH',
    })

    expect(accessMock).toHaveBeenCalledWith(WALLET, 12, { refId: 'ref-1', chain: 'bsc' })
  })

  it('maps an exhausted budget to budget_exhausted', async () => {
    accessMock.mockResolvedValue({
      allowed: false,
      mode: 'denied',
      amountWei: '0',
      insufficient: true,
      payment: PAYMENT,
      spendCode: 'PER_CALL_TOKEN_CAP_EXCEEDED',
    })

    const result = (await executeToolCall('actora_agent_call', {
      agentId: 12,
      input: 'hi',
      refId: 'ref-2',
      access_token: TOKEN,
    })) as any
    expect(result.paymentRequired.reason).toBe('budget_exhausted')
  })

  it('reports a missing per-call price without a payment block', async () => {
    accessMock.mockResolvedValue({
      allowed: false,
      mode: 'denied',
      amountWei: '0',
      reason: 'Agent #12 未设置按次价（需开发者按 USDC 定价）',
      spendCode: 'PER_CALL_PRICE_NOT_CONFIGURED',
    })

    const result = (await executeToolCall('actora_agent_call', {
      agentId: 12,
      input: 'hi',
      access_token: TOKEN,
    })) as any
    expect(result.error).toBe('per_call_price_not_configured')
    expect(result.paymentRequired).toBeUndefined()
  })
})

describe('actora_agent_call — 执行', () => {
  it('runs the agent after a subscription grants access, without charging', async () => {
    accessMock.mockResolvedValue({ allowed: true, mode: 'subscription', amountWei: '0' })
    const fetchMock = vi.fn().mockResolvedValue(
      new Response('data: {"type":"text","content":"hello"}\n\n', {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      })
    )
    vi.stubGlobal('fetch', fetchMock)

    const result = (await executeToolCall('actora_agent_call', {
      agentId: 12,
      input: 'say hi',
      refId: 'ref-3',
      access_token: TOKEN,
    })) as any

    expect(result).toMatchObject({ agentId: 12, payment: 'subscription', amountWei: '0', reply: 'hello' })
    const [url, init] = fetchMock.mock.calls[0]
    expect(String(url)).toContain('/agent/runs')
    expect(JSON.parse(String(init.body))).toMatchObject({ message: 'say hi', agentId: 12 })
  })

  it('returns the paid amount for a subscription-backed execution', async () => {
    accessMock.mockResolvedValue({
      allowed: true,
      mode: 'subscription',
      amountWei: '50000',
      payment: PAYMENT,
    })
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response('data: {"type":"text","content":"done"}\n\n', {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        })
      )
    )

    const result = (await executeToolCall('actora_agent_call', {
      agentId: 12,
      input: 'go',
      access_token: TOKEN,
    })) as any

    expect(result).toMatchObject({
      chain: 'BSC',
      payment: 'subscription',
      amountWei: '50000',
      reply: 'done',
    })
    // 未传 refId 时必须自动生成并回传，供授权后重试复用
    expect(result.refId).toMatch(/^mcp:/)
  })
})
