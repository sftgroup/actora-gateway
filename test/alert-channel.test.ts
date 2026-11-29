// Actora Gateway — 统一告警通道单测（飞书 / 通用 Webhook / 去重）
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { config } from '../src/config'
import {
  buildFeishuBody,
  feishuSign,
  resetAlertDedupe,
  sendAlert,
} from '../src/services/alert-channel'

const original = {
  feishu: config.alertFeishuWebhookUrl,
  secret: config.alertFeishuSecret,
  generic: config.alertWebhookUrl,
  legacy: config.x402AlertWebhookUrl,
  dedupe: config.alertDedupeMs,
}

beforeEach(() => {
  resetAlertDedupe()
  config.alertFeishuWebhookUrl = ''
  config.alertFeishuSecret = ''
  config.alertWebhookUrl = ''
  config.x402AlertWebhookUrl = ''
  config.alertDedupeMs = 300_000
})

afterEach(() => {
  config.alertFeishuWebhookUrl = original.feishu
  config.alertFeishuSecret = original.secret
  config.alertWebhookUrl = original.generic
  config.x402AlertWebhookUrl = original.legacy
  config.alertDedupeMs = original.dedupe
  vi.unstubAllGlobals()
})

describe('buildFeishuBody', () => {
  it('构造文本消息（未开签名时不带 timestamp/sign）', () => {
    const at = new Date('2026-11-16T00:00:00.000Z')
    const body = buildFeishuBody('platform.deposit_alert', { alert: 'x' }, '', at)

    expect(body.msg_type).toBe('text')
    expect((body.content as { text: string }).text).toContain('platform.deposit_alert')
    expect((body.content as { text: string }).text).toContain('"alert": "x"')
    expect(body.timestamp).toBeUndefined()
    expect(body.sign).toBeUndefined()
  })

  it('开启签名时附带与官方算法一致的 sign', () => {
    const at = new Date('2026-11-16T00:00:00.000Z')
    const body = buildFeishuBody('platform.keel_chain_down', { chain: 'bsc' }, 'secret', at)
    const timestamp = String(Math.floor(at.getTime() / 1000))

    expect(body.timestamp).toBe(timestamp)
    expect(body.sign).toBe(feishuSign(Number(timestamp), 'secret'))
  })
})

describe('sendAlert', () => {
  it('未配置任何通道 → 只写日志，不发请求', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)

    await sendAlert('platform.deposit_alert', { alert: 'x' })

    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('配置飞书 → POST 飞书文本消息', async () => {
    config.alertFeishuWebhookUrl = 'https://open.feishu.test/bot/hook'
    const fetchMock = vi.fn().mockResolvedValue({ ok: true })
    vi.stubGlobal('fetch', fetchMock)

    await sendAlert('platform.deposit_alert', { alert: 'deposit_wrong_chain=1' })

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe('https://open.feishu.test/bot/hook')
    expect(init.method).toBe('POST')
    const body = JSON.parse(init.body)
    expect(body.msg_type).toBe('text')
    expect(body.content.text).toContain('platform.deposit_alert')
    expect(body.content.text).toContain('deposit_wrong_chain=1')
  })

  it('飞书 + 通用 Webhook 同时配置 → 各发一条', async () => {
    config.alertFeishuWebhookUrl = 'https://open.feishu.test/bot/hook'
    config.alertWebhookUrl = 'https://hooks.test/generic'
    const fetchMock = vi.fn().mockResolvedValue({ ok: true })
    vi.stubGlobal('fetch', fetchMock)

    await sendAlert('platform.keel_status_failed', { error: 'boom' })

    expect(fetchMock).toHaveBeenCalledTimes(2)
    const urls = fetchMock.mock.calls.map(([url]) => url)
    expect(urls).toEqual(
      expect.arrayContaining(['https://open.feishu.test/bot/hook', 'https://hooks.test/generic']),
    )
    const generic = fetchMock.mock.calls.find(([url]) => url === 'https://hooks.test/generic')
    expect(JSON.parse(generic![1].body)).toMatchObject({
      type: 'platform.keel_status_failed',
      service: 'actora-gateway',
      payload: { error: 'boom' },
    })
  })

  it('同一 dedupeKey 在窗口内只发一次', async () => {
    config.alertFeishuWebhookUrl = 'https://open.feishu.test/bot/hook'
    const fetchMock = vi.fn().mockResolvedValue({ ok: true })
    vi.stubGlobal('fetch', fetchMock)

    await sendAlert('platform.deposit_alert', { n: 1 }, { dedupeKey: 'deposit:scan_lag' })
    await sendAlert('platform.deposit_alert', { n: 2 }, { dedupeKey: 'deposit:scan_lag' })

    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('通道失败不抛错', async () => {
    config.alertFeishuWebhookUrl = 'https://open.feishu.test/bot/hook'
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('boom')))

    await expect(sendAlert('platform.deposit_alert', { alert: 'x' })).resolves.toBeUndefined()
  })

  it('飞书返回 200 但业务 code≠0（如签名错误）也不抛错', async () => {
    config.alertFeishuWebhookUrl = 'https://open.feishu.test/bot/hook'
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        text: async () => '{"code":19021,"msg":"sign match fail"}',
      }),
    )

    await expect(sendAlert('platform.deposit_alert', { alert: 'x' })).resolves.toBeUndefined()
  })
})
