// Actora Gateway — Stripe 协议层单测（法币订阅轨）
// 覆盖：周期归一化 / wei→美分取整与汇率缺失 / webhook 验签（正、负、超窗口）/
//       事件解析 / Checkout Session 请求体（服务端定价 + metadata 归属）。
// 无真实网络：fetch 全 mock。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { createHmac } from 'crypto'
import {
  normalizeInterval,
  weiToCents,
  verifyWebhookSignature,
  parseStripeEvent,
  createCheckoutSession,
} from '../src/services/stripe'

const SECRET = 'whsec_test_123'

function sign(rawBody: string, secret = SECRET, timestamp = Math.floor(Date.now() / 1000)): string {
  const digest = createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest('hex')
  return `t=${timestamp},v1=${digest}`
}

describe('normalizeInterval', () => {
  it('保留 Stripe 原生周期', () => {
    expect(normalizeInterval('day')).toEqual({ interval: 'day', intervalCount: 1 })
    expect(normalizeInterval('WEEK')).toEqual({ interval: 'week', intervalCount: 1 })
    expect(normalizeInterval('year')).toEqual({ interval: 'year', intervalCount: 1 })
  })

  it('quarter 折算为 month × 3', () => {
    expect(normalizeInterval('quarter')).toEqual({ interval: 'month', intervalCount: 3 })
  })

  it('未知 / 空周期回落 month × 1（不因脏数据 500）', () => {
    expect(normalizeInterval('biweekly')).toEqual({ interval: 'month', intervalCount: 1 })
    expect(normalizeInterval('')).toEqual({ interval: 'month', intervalCount: 1 })
  })
})

describe('weiToCents', () => {
  it('1 枚 @ $1 = 100 分', () => {
    expect(weiToCents(10n ** 18n, 1)).toBe(100)
  })

  it('按链原生币美元价折算（1 枚 @ $3000 = 300000 分）', () => {
    expect(weiToCents(10n ** 18n, 3000)).toBe(300000)
  })

  it('不足 1 分向上取整（不许把 0.5 分收成 0 分）', () => {
    expect(weiToCents(5n * 10n ** 15n, 1)).toBe(1) // 0.005 USD
  })

  it('0 价返回 0（免费计划由上层判 409），不当作错误', () => {
    expect(weiToCents(0n, 1)).toBe(0)
  })

  it('汇率未配置 / 非法 → null（宁可不收款，不猜汇率）', () => {
    expect(weiToCents(10n ** 18n, 0)).toBeNull()
    expect(weiToCents(10n ** 18n, -1)).toBeNull()
    expect(weiToCents(10n ** 18n, Number.NaN)).toBeNull()
  })
})

describe('verifyWebhookSignature', () => {
  const body = JSON.stringify({ id: 'evt_1', type: 'invoice.paid' })

  it('合法签名通过', () => {
    expect(verifyWebhookSignature(body, sign(body), SECRET)).toBe(true)
  })

  it('v1 大写同样接受', () => {
    const header = sign(body).replace(/v1=([0-9a-f]+)/, (_m, hex: string) => `v1=${hex.toUpperCase()}`)
    expect(verifyWebhookSignature(body, header, SECRET)).toBe(true)
  })

  it('签名错误 / 密钥错误 / body 被改动 → 拒绝', () => {
    expect(verifyWebhookSignature(body, `t=${Math.floor(Date.now() / 1000)},v1=${'0'.repeat(64)}`, SECRET)).toBe(false)
    expect(verifyWebhookSignature(body, sign(body, 'whsec_other'), SECRET)).toBe(false)
    expect(verifyWebhookSignature(`${body} `, sign(body), SECRET)).toBe(false)
  })

  it('超出 300 秒容忍窗口 → 拒绝（防重放）', () => {
    const stale = Math.floor(Date.now() / 1000) - 400
    expect(verifyWebhookSignature(body, sign(body, SECRET, stale), SECRET)).toBe(false)
    // 未来时间同样按绝对差拒
    const future = Math.floor(Date.now() / 1000) + 400
    expect(verifyWebhookSignature(body, sign(body, SECRET, future), SECRET)).toBe(false)
  })

  it('缺 secret / 缺签名头 / 缺 v1 → 拒绝', () => {
    expect(verifyWebhookSignature(body, sign(body), '')).toBe(false)
    expect(verifyWebhookSignature(body, '', SECRET)).toBe(false)
    expect(verifyWebhookSignature(body, `t=${Math.floor(Date.now() / 1000)}`, SECRET)).toBe(false)
  })
})

describe('parseStripeEvent', () => {
  it('取出 id / type / data.object', () => {
    const evt = parseStripeEvent(JSON.stringify({ id: 'evt_1', type: 'invoice.paid', data: { object: { id: 'in_1' } } }))
    expect(evt).toEqual({ id: 'evt_1', type: 'invoice.paid', object: { id: 'in_1' } })
  })

  it('缺字段时给空值而不是 undefined', () => {
    expect(parseStripeEvent('{}')).toEqual({ id: '', type: '', object: {} })
  })

  it('非法 JSON 抛 SyntaxError（路由映射 400）', () => {
    expect(() => parseStripeEvent('not-json')).toThrow(SyntaxError)
  })
})

describe('createCheckoutSession', () => {
  const fetchMock = vi.fn()

  beforeEach(() => {
    fetchMock.mockReset()
    vi.stubGlobal('fetch', fetchMock)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('按服务端金额创建订阅 session，业务归属写进 metadata', async () => {
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ id: 'cs_test_1', url: 'https://checkout.stripe.com/c/pay/cs_test_1' }),
    })

    const result = await createCheckoutSession({
      amountCents: 1250,
      currency: 'USD',
      period: 'quarter',
      subscriber: '0xABCDEF',
      agentId: 42,
      planId: 7,
      chain: 'bsc',
      successUrl: 'https://actora.codes/ok',
      cancelUrl: 'https://actora.codes/cancel',
    })

    expect(result).toEqual({ sessionId: 'cs_test_1', url: 'https://checkout.stripe.com/c/pay/cs_test_1' })

    const [url, init] = fetchMock.mock.calls[0]
    expect(String(url)).toMatch(/\/checkout\/sessions$/)
    const body = init.body as URLSearchParams
    expect(body.get('mode')).toBe('subscription')
    expect(body.get('line_items[0][price_data][unit_amount]')).toBe('1250')
    expect(body.get('line_items[0][price_data][currency]')).toBe('usd')
    expect(body.get('line_items[0][price_data][recurring][interval]')).toBe('month')
    expect(body.get('line_items[0][price_data][recurring][interval_count]')).toBe('3')
    // 归属：既给 session，也转发到 Subscription（invoice.* 事件能读到）
    expect(body.get('metadata[agent_id]')).toBe('42')
    expect(body.get('metadata[plan_id]')).toBe('7')
    expect(body.get('subscription_data[metadata][subscriber]')).toBe('0xABCDEF')
    expect(body.get('client_reference_id')).toBe('0xABCDEF|agent-subscription|42|7|bsc')
    expect(body.get('success_url')).toBe('https://actora.codes/ok')
  })

  it('Stripe 返回错误 → 抛错（上层映射 502）', async () => {
    fetchMock.mockResolvedValue({
      ok: false,
      status: 402,
      json: async () => ({ error: { message: 'card declined' } }),
    })

    await expect(
      createCheckoutSession({
        amountCents: 500,
        currency: 'usd',
        period: 'month',
        subscriber: '0xabc',
        agentId: 1,
        planId: 2,
        chain: 'bsc',
      })
    ).rejects.toThrow(/card declined/)
  })
})
