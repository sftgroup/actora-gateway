// Actora Gateway — x402 告警单测（Webhook / 去重 / 不抛错）
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { config } from '../src/config'
import { resetX402AlertDedupe, sendX402Alert } from '../src/services/x402-alerts'

const original = { webhook: config.x402AlertWebhookUrl }

beforeEach(() => {
  resetX402AlertDedupe()
  config.x402AlertWebhookUrl = ''
})

afterEach(() => {
  config.x402AlertWebhookUrl = original.webhook
  vi.unstubAllGlobals()
})

describe('sendX402Alert', () => {
  it('未配置 Webhook 时只写日志，不发请求', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)

    await sendX402Alert('x402.pack_low', { callsRemaining: 10 })

    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('配置 Webhook → POST 结构化 JSON', async () => {
    config.x402AlertWebhookUrl = 'https://hooks.test/x402'
    const fetchMock = vi.fn().mockResolvedValue({ ok: true })
    vi.stubGlobal('fetch', fetchMock)

    await sendX402Alert('x402.self_dealing', { payer: '0xabc' }, 'self:0xabc')

    expect(fetchMock).toHaveBeenCalledTimes(1)
    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe('https://hooks.test/x402')
    expect(init.method).toBe('POST')
    expect(JSON.parse(init.body)).toMatchObject({
      type: 'x402.self_dealing',
      service: 'actora-gateway',
      payload: { payer: '0xabc' },
    })
  })

  it('同一 dedupeKey 5 分钟内只发一次', async () => {
    config.x402AlertWebhookUrl = 'https://hooks.test/x402'
    const fetchMock = vi.fn().mockResolvedValue({ ok: true })
    vi.stubGlobal('fetch', fetchMock)

    await sendX402Alert('x402.loop_detected', { n: 1 }, 'loop:t:a')
    await sendX402Alert('x402.loop_detected', { n: 2 }, 'loop:t:a')

    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('Webhook 失败不抛错（不影响收款主流程）', async () => {
    config.x402AlertWebhookUrl = 'https://hooks.test/x402'
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('boom')))

    await expect(sendX402Alert('x402.commit_failed', { tx: '0x1' })).resolves.toBeUndefined()
  })
})
