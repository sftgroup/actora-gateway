// ---------------------------------------------------------------------------
// Actora Gateway — ConversationProxy SSE 代理参数
// ---------------------------------------------------------------------------
// 目标（G3 验收）：对话流走 SSE，必须
//   1. 向上游声明 Accept: text/event-stream，并关闭各层缓冲（X-Accel-Buffering）；
//   2. 不设置总时长超时（只设连接超时），避免截断长流。
// 这里断言请求头；超时语义靠“fetch 不收到 AbortSignal.timeout”体现，
// 由实现中 AbortController + 响应头到达即 clearTimeout 保证。
// ---------------------------------------------------------------------------
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ConversationProxy } from '../src/services/conversation-proxy'

const TOKEN = 'test-conversation-token'
const proxy = new ConversationProxy('http://conversation.internal:8100', TOKEN)

function stubFetch() {
  const calls: Array<{ url: string; init: RequestInit }> = []
  const mock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} })
    return new Response('data: {"type":"done"}\n\n', {
      status: 200,
      headers: { 'Content-Type': 'text/event-stream' },
    })
  })
  vi.stubGlobal('fetch', mock)
  return calls
}

function headerOf(init: RequestInit, name: string): string | undefined {
  return (init.headers as Record<string, string>)[name]
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('ConversationProxy SSE 参数', () => {
  it('streamTaskEvents：声明事件流并关闭上游缓冲', async () => {
    const calls = stubFetch()
    const res = await proxy.streamTaskEvents('task-1')
    expect(res.status).toBe(200)
    expect(calls).toHaveLength(1)
    expect(calls[0].url).toBe('http://conversation.internal:8100/tasks/task-1/events')

    const init = calls[0].init
    expect(headerOf(init, 'Accept')).toBe('text/event-stream')
    expect(headerOf(init, 'Cache-Control')).toBe('no-cache')
    expect(headerOf(init, 'Connection')).toBe('keep-alive')
    expect(headerOf(init, 'X-Accel-Buffering')).toBe('no')
    expect(headerOf(init, 'X-Internal-Token')).toBe(TOKEN)
    // 只用 AbortController（连接超时），不用覆盖整条流的 AbortSignal.timeout。
    expect(init.signal).toBeInstanceOf(AbortSignal)
  })

  it('streamRun：保留租户 / BYOK 头，并叠加 SSE 参数', async () => {
    const calls = stubFetch()
    await proxy.streamRun({
      tenantAddress: '0xTenant',
      message: 'hi',
      headerApiKey: 'sk-test',
      headerEndpoint: 'https://api.example.com',
      headerModel: 'm',
      endUserId: 'user-1',
    })

    const init = calls[0].init
    expect(calls[0].url).toBe('http://conversation.internal:8100/runs')
    expect(init.method).toBe('POST')
    expect(headerOf(init, 'X-Tenant-Address')).toBe('0xTenant')
    expect(headerOf(init, 'X-End-User-Id')).toBe('user-1')
    expect(headerOf(init, 'X-Llm-Api-Key')).toBe('sk-test')
    expect(headerOf(init, 'X-Llm-Endpoint')).toBe('https://api.example.com')
    expect(headerOf(init, 'X-Llm-Model')).toBe('m')
    expect(headerOf(init, 'Accept')).toBe('text/event-stream')
    expect(headerOf(init, 'X-Accel-Buffering')).toBe('no')
  })
})
