// AgentX Gateway — User Session Key Auto-Pay（AItrader REQ-1）单元测试。
// 覆盖：isUserSessionPayerEnabled 开关判定、resolveUserX402PaySession 会话筛选
// （x402-pay 模板 / 白名单 / calldata / 有效期）、trySessionKeyPayForDelegation
// 成功放行与各类失败降级（无会话/引擎错误/交易失败/verify 未入账）。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const verifyAndCreditMock = vi.hoisted(() => vi.fn())

vi.mock('../src/config', () => ({
  config: {
    sessionKeyServerUrl: 'http://sk-engine:3500',
    sessionKeyApiToken: 'token',
    sessionKeyChain: 'oxachain',
    x402PayTo: '0xPayTo00000000000000000000000000000000',
    x402EscrowAddress: '',
  },
}))

vi.mock('../src/services/x402', () => ({
  verifyAndCredit: verifyAndCreditMock,
}))

vi.mock('../src/services/chain-data-reader', () => ({
  log: { info: vi.fn(), warn: vi.fn() },
}))

import { config } from '../src/config'
import {
  isUserSessionPayerEnabled,
  resolveUserX402PaySession,
  trySessionKeyPayForDelegation,
} from '../src/services/user-session-payer'

const USER = '0xuser'
const PAY_TO = '0xpayto00000000000000000000000000000000'
const SESSION_ADDRESS = '0xsessionaddr000000000000000000000000'
const PRICE = '1000000000000000'

function okResponse(data: unknown) {
  return { ok: true, status: 200, json: async () => ({ code: 200, data, message: 'ok' }) }
}

function errResponse(status: number, message: string) {
  return { ok: false, status, json: async () => ({ code: status, message }) }
}

const fetchMock = vi.fn()
vi.stubGlobal('fetch', fetchMock)

beforeEach(() => {
  vi.clearAllMocks()
  config.sessionKeyServerUrl = 'http://sk-engine:3500'
  config.sessionKeyApiToken = 'token'
  config.sessionKeyChain = 'oxachain'
  config.x402PayTo = '0xPayTo00000000000000000000000000000000'
  config.x402EscrowAddress = ''
})

afterEach(() => {
  vi.restoreAllMocks()
})

function activeSession(overrides: Record<string, unknown> = {}) {
  return {
    id: 'sess-1',
    userId: USER,
    chain: 'oxachain',
    sessionAddress: SESSION_ADDRESS,
    validUntil: new Date(Date.now() + 86400_000).toISOString(),
    permissions: { contracts: [PAY_TO], functions: [] },
    maxPerTx: '0.001',
    maxTotal: '10',
    totalSpent: '0',
    status: 'active',
    ...overrides,
  }
}

describe('isUserSessionPayerEnabled', () => {
  it('启用：serverUrl + payTo 配置且未配置 escrow', () => {
    expect(isUserSessionPayerEnabled()).toBe(true)
  })

  it('禁用：未配置 SESSION_KEY_SERVER_URL', () => {
    config.sessionKeyServerUrl = ''
    expect(isUserSessionPayerEnabled()).toBe(false)
  })

  it('禁用：未配置 X402_PAY_TO', () => {
    config.x402PayTo = ''
    expect(isUserSessionPayerEnabled()).toBe(false)
  })

  it('禁用：配置了 escrow（x402-pay 模板禁止 calldata，escrow 需 deposit calldata）', () => {
    config.x402EscrowAddress = '0xEscrow'
    expect(isUserSessionPayerEnabled()).toBe(false)
  })
})

describe('resolveUserX402PaySession', () => {
  it('命中：active x402-pay 会话（合约白名单覆盖 payTo、无 calldata、未过期）', async () => {
    fetchMock.mockResolvedValue(okResponse({ sessions: [activeSession()] }))
    const s = await resolveUserX402PaySession(USER)
    expect(s).not.toBeNull()
    expect(s!.sessionAddress).toBe(SESSION_ADDRESS)
    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining(`/api/v1/sessions?user=${encodeURIComponent(USER)}&chain=oxachain&status=active`),
      expect.anything(),
    )
  })

  it('跳过：合约白名单不含 payTo', async () => {
    fetchMock.mockResolvedValue(okResponse({
      sessions: [activeSession({ permissions: { contracts: ['0xOther'], functions: [] } })],
    }))
    expect(await resolveUserX402PaySession(USER)).toBeNull()
  })

  it('跳过：带 calldata 权限（functions 非空，非纯 value 转账）', async () => {
    fetchMock.mockResolvedValue(okResponse({
      sessions: [activeSession({ permissions: { contracts: [PAY_TO], functions: ['0xa9059cbb'] } })],
    }))
    expect(await resolveUserX402PaySession(USER)).toBeNull()
  })

  it('跳过：已过期', async () => {
    fetchMock.mockResolvedValue(okResponse({
      sessions: [activeSession({ validUntil: new Date(Date.now() - 1000).toISOString() })],
    }))
    expect(await resolveUserX402PaySession(USER)).toBeNull()
  })

  it('降级：引擎请求失败返回 null', async () => {
    fetchMock.mockRejectedValue(new Error('ECONNREFUSED'))
    expect(await resolveUserX402PaySession(USER)).toBeNull()
  })
})

describe('trySessionKeyPayForDelegation', () => {
  it('禁用：未配置 SESSION_KEY_SERVER_URL → 直接返回 null 且不调用引擎', async () => {
    config.sessionKeyServerUrl = ''
    expect(await trySessionKeyPayForDelegation({ userAddress: USER, payTo: PAY_TO, priceWei: PRICE })).toBeNull()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('无可用会话 → null', async () => {
    fetchMock.mockResolvedValue(okResponse({ sessions: [] }))
    expect(await trySessionKeyPayForDelegation({ userAddress: USER, payTo: PAY_TO, priceWei: PRICE })).toBeNull()
  })

  it('成功：引擎 execute 返回 success → verifyAndCredit 入账 → 返回 sessionAddress', async () => {
    fetchMock
      .mockResolvedValueOnce(okResponse({ sessions: [activeSession()] }))       // listSessions
      .mockResolvedValueOnce(okResponse({ txHash: '0xabc', status: 'success' })) // execute
    verifyAndCreditMock.mockResolvedValue(BigInt(PRICE))

    const payer = await trySessionKeyPayForDelegation({ userAddress: USER, payTo: PAY_TO, priceWei: PRICE })
    expect(payer).toBe(SESSION_ADDRESS)
    expect(verifyAndCreditMock).toHaveBeenCalledWith('0xabc', 'oxachain')
    const executeBody = JSON.parse(fetchMock.mock.calls[1][1].body)
    expect(executeBody).toMatchObject({
      sessionId: 'sess-1', chain: 'oxachain', to: PAY_TO, data: '0x', value: PRICE,
    })
  })

  it('降级：execute 返回 failed（如 sessionAddress 余额不足）→ null，不 verify', async () => {
    fetchMock
      .mockResolvedValueOnce(okResponse({ sessions: [activeSession()] }))
      .mockResolvedValueOnce(okResponse({ txHash: '', status: 'failed', errorReason: 'insufficient funds' }))
    expect(await trySessionKeyPayForDelegation({ userAddress: USER, payTo: PAY_TO, priceWei: PRICE })).toBeNull()
    expect(verifyAndCreditMock).not.toHaveBeenCalled()
  })

  it('降级：verifyAndCredit 未入账（null）→ null', async () => {
    fetchMock
      .mockResolvedValueOnce(okResponse({ sessions: [activeSession()] }))
      .mockResolvedValueOnce(okResponse({ txHash: '0xabc', status: 'success' }))
    verifyAndCreditMock.mockResolvedValue(null)
    expect(await trySessionKeyPayForDelegation({ userAddress: USER, payTo: PAY_TO, priceWei: PRICE })).toBeNull()
  })

  it('降级：引擎 execute 返回错误（如 QUOTA_EXHAUSTED HTTP 4xx）→ null', async () => {
    fetchMock
      .mockResolvedValueOnce(okResponse({ sessions: [activeSession()] }))
      .mockResolvedValueOnce(errResponse(409, 'QUOTA_EXHAUSTED'))
    expect(await trySessionKeyPayForDelegation({ userAddress: USER, payTo: PAY_TO, priceWei: PRICE })).toBeNull()
  })
})
