// Actora Gateway — x402 容量巡检单测（次数包余量 / settler 水位）
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { config } from '../src/config'
import {
  fetchKeelPackBalance,
  fetchSettlerBalanceWei,
  runX402CapacityCheck,
} from '../src/services/x402-capacity-monitor'

const alertMock = vi.hoisted(() => ({ sendX402Alert: vi.fn() }))
vi.mock('../src/services/x402-alerts', () => alertMock)

const chainMock = vi.hoisted(() => ({ getNativeBalance: vi.fn() }))
vi.mock('../src/services/chain-data-reader', () => ({
  chainDataReader: chainMock,
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}))

const original = {
  paymentsUrl: config.keelX402PaymentsUrl,
  key: config.keelX402PaymentsKey,
  minCalls: config.x402PackMinCalls,
  settlerUrl: config.x402SettlerStatusUrl,
  settlerAddress: config.x402SettlerAddress,
  settlerChain: config.x402SettlerChain,
  settlerMin: config.x402SettlerMinBalanceWei,
}

beforeEach(() => {
  alertMock.sendX402Alert.mockReset().mockResolvedValue(undefined)
  chainMock.getNativeBalance.mockReset().mockResolvedValue(0n)
  config.keelX402PaymentsUrl = 'https://keel.test/v1/payment'
  config.keelX402PaymentsKey = 'sk_payment_test'
  config.x402PackMinCalls = 300
  config.x402SettlerStatusUrl = ''
  config.x402SettlerAddress = ''
  config.x402SettlerChain = 'base'
  config.x402SettlerMinBalanceWei = '400000000000000'
})

afterEach(() => {
  config.keelX402PaymentsUrl = original.paymentsUrl
  config.keelX402PaymentsKey = original.key
  config.x402PackMinCalls = original.minCalls
  config.x402SettlerStatusUrl = original.settlerUrl
  config.x402SettlerAddress = original.settlerAddress
  config.x402SettlerChain = original.settlerChain
  config.x402SettlerMinBalanceWei = original.settlerMin
  vi.unstubAllGlobals()
})

describe('fetchKeelPackBalance', () => {
  it('未配置 key → null（不请求、不告警）', async () => {
    config.keelX402PaymentsKey = ''
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)

    await expect(fetchKeelPackBalance()).resolves.toBeNull()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('带 Bearer key 读取 callsRemaining', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ callsRemaining: '492' }),
    })
    vi.stubGlobal('fetch', fetchMock)

    await expect(fetchKeelPackBalance()).resolves.toEqual({ callsRemaining: 492 })
    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe('https://keel.test/v1/payment/x402/settle-packs/balance?limit=200')
    expect(init.headers.Authorization).toBe('Bearer sk_payment_test')
  })
})

describe('runX402CapacityCheck', () => {
  it('余量低于阈值 → pack_low 告警', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({ ok: true, json: async () => ({ callsRemaining: 120 }) }),
    )

    await runX402CapacityCheck()

    expect(alertMock.sendX402Alert).toHaveBeenCalledWith(
      'x402.pack_low',
      { callsRemaining: 120, threshold: 300 },
      'pack_low',
    )
  })

  it('余量充足 → 不告警', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({ ok: true, json: async () => ({ callsRemaining: 492 }) }),
    )

    await runX402CapacityCheck()

    expect(alertMock.sendX402Alert).not.toHaveBeenCalled()
  })

  it('余量查询失败 → 告警（不能静默）', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status: 503 }))

    await runX402CapacityCheck()

    expect(alertMock.sendX402Alert).toHaveBeenCalledWith(
      'x402.pack_low',
      expect.objectContaining({ reason: 'balance_query_failed' }),
      'pack_query_failed',
    )
  })

  it('未配置 settler URL → 跳过水位检查', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({ ok: true, json: async () => ({ callsRemaining: 999 }) }),
    )

    await runX402CapacityCheck()

    expect(alertMock.sendX402Alert).not.toHaveBeenCalled()
  })

  it('settler 水位低于阈值 → settler_low 告警', async () => {
    config.x402SettlerStatusUrl = 'https://keel.test/settler'
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation((url: string) =>
        Promise.resolve({
          ok: true,
          json: async () =>
            url.includes('balance') ? { callsRemaining: 999 } : { balanceWei: '1000' },
        }),
      ),
    )

    await runX402CapacityCheck()

    expect(alertMock.sendX402Alert).toHaveBeenCalledWith(
      'x402.settler_low',
      { balanceWei: '1000', thresholdWei: '400000000000000' },
      'settler_low',
    )
  })

  it('无状态接口 → 用 settler 地址链上余额兜底并告警', async () => {
    config.x402SettlerAddress = '0x1111111111111111111111111111111111111111'
    chainMock.getNativeBalance.mockResolvedValue(1000n)
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({ ok: true, json: async () => ({ callsRemaining: 999 }) }),
    )

    await runX402CapacityCheck()

    expect(chainMock.getNativeBalance).toHaveBeenCalledWith(
      'base',
      '0x1111111111111111111111111111111111111111',
    )
    expect(alertMock.sendX402Alert).toHaveBeenCalledWith(
      'x402.settler_low',
      { balanceWei: '1000', thresholdWei: '400000000000000' },
      'settler_low',
    )
  })

  it('兜底余额充足 → 不告警', async () => {
    config.x402SettlerAddress = '0x1111111111111111111111111111111111111111'
    chainMock.getNativeBalance.mockResolvedValue(400000000000000n)
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({ ok: true, json: async () => ({ callsRemaining: 999 }) }),
    )

    await runX402CapacityCheck()

    expect(alertMock.sendX402Alert).not.toHaveBeenCalled()
  })

  it('兜底读链失败 → 告警（不能静默）', async () => {
    config.x402SettlerAddress = '0x1111111111111111111111111111111111111111'
    chainMock.getNativeBalance.mockRejectedValue(new Error('rpc down'))
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({ ok: true, json: async () => ({ callsRemaining: 999 }) }),
    )

    await runX402CapacityCheck()

    expect(alertMock.sendX402Alert).toHaveBeenCalledWith(
      'x402.settler_low',
      expect.objectContaining({ reason: 'chain_balance_query_failed' }),
      'settler_query_failed',
    )
  })
})

describe('fetchSettlerBalanceWei', () => {
  it('兼容嵌套 settler.balance', async () => {
    config.x402SettlerStatusUrl = 'https://keel.test/settler'
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({ ok: true, json: async () => ({ settler: { balance: '42' } }) }),
    )

    await expect(fetchSettlerBalanceWei()).resolves.toBe(42n)
  })
})
