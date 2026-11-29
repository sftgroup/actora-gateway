import { describe, it, expect } from 'vitest'

import { serializePayload } from '../src/services/sandbox-runs'

describe('serializePayload（2.5 调用入参/出参留痕）', () => {
  it('脱敏 token / 密钥类字段', () => {
    const text = serializePayload({
      q: 'hi',
      access_token: 'jwt',
      nested: { apiKey: 'sk-live', ok: 1 },
    })

    expect(text).toBe('{"q":"hi","access_token":"***","nested":{"apiKey":"***","ok":1}}')
  })

  it('超过 4000 字符截断并标注剩余长度', () => {
    const text = serializePayload({ data: 'x'.repeat(5000) }) ?? ''

    expect(text.length).toBeLessThan(4200)
    expect(text).toContain('…(truncated')
  })

  it('字符串原样保留，null / undefined 不落库', () => {
    expect(serializePayload('HTTP 500')).toBe('HTTP 500')
    expect(serializePayload(null)).toBeNull()
    expect(serializePayload(undefined)).toBeNull()
  })
})
