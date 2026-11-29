// Actora Gateway — 执行结果失败判定单测。
// 覆盖正常错误事件（{error}）与旧版上游把 SDK 异常当正文（"Agent loop error: …"）的兜底。
import { describe, it, expect } from 'vitest'
import { loopErrorText } from '../src/domains/dev-ecosystem/services/mcp-executor'

describe('loopErrorText', () => {
  it('detects a top-level error field from an SSE error event', () => {
    expect(loopErrorText({ error: 'HTTP 401: invalid api key' })).toBe('HTTP 401: invalid api key')
  })

  it('falls back to a stable marker when error is not a string', () => {
    expect(loopErrorText({ error: { code: 401 } })).toBe('error')
  })

  it('detects the legacy "Agent loop error:" reply text', () => {
    expect(
      loopErrorText({ reply: 'Agent loop error: HTTP 401: Authentication Fails', tool_calls: [] }),
    ).toBe('Agent loop error: HTTP 401: Authentication Fails')
  })

  it('tolerates leading whitespace in the legacy error text', () => {
    expect(loopErrorText({ reply: '  Agent loop error: boom' })).toBe('Agent loop error: boom')
  })

  it('treats a normal reply as success', () => {
    expect(loopErrorText({ reply: 'pong', tool_calls: [] })).toBeNull()
    // 正文里出现该词但不在开头 → 不算失败
    expect(loopErrorText({ reply: 'ok. Agent loop error: none' })).toBeNull()
  })

  it('returns null for non-object replies', () => {
    expect(loopErrorText(undefined)).toBeNull()
    expect(loopErrorText(null)).toBeNull()
    expect(loopErrorText('Agent loop error: text')).toBeNull()
  })
})
