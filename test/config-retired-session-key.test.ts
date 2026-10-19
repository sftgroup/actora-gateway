// Actora Gateway — Session Key 旧引擎下线的配置兜底单测。
// infraX projects/session-key 已于 2026-10-16 下线，旧域名仍解析到旧实例；
// 指向旧域名时一律按「未配置」处理 → A2A 委派退回人工付款。
import { describe, it, expect, vi } from 'vitest'

import { resolveSessionKeyServerUrl } from '../src/config'

describe('resolveSessionKeyServerUrl', () => {
  it('空值 / 空白 → 空串（能力禁用）', () => {
    expect(resolveSessionKeyServerUrl(undefined)).toBe('')
    expect(resolveSessionKeyServerUrl('')).toBe('')
    expect(resolveSessionKeyServerUrl('   ')).toBe('')
  })

  it('旧域名（含端口 / 路径 / 大小写）→ 空串', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    for (const url of [
      'https://sk.0xainet.top',
      'https://sk.0xainet.top/',
      'https://SK.0xainet.top:443',
      'http://infrax.0xainet.top/api',
    ]) {
      expect(resolveSessionKeyServerUrl(url)).toBe('')
    }
    expect(warn).toHaveBeenCalledTimes(4)
    warn.mockRestore()
  })

  it('其他自建引擎地址原样保留', () => {
    expect(resolveSessionKeyServerUrl('https://engine.example.com')).toBe('https://engine.example.com')
    expect(resolveSessionKeyServerUrl('https://keel.codes')).toBe('https://keel.codes')
  })

  it('非法 URL 原样保留（不静默改写调用方配置）', () => {
    expect(resolveSessionKeyServerUrl('not-a-url')).toBe('not-a-url')
  })
})
