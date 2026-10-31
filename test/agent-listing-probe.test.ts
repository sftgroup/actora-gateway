import { describe, it, expect, vi, afterEach } from 'vitest'
import { probeListing } from '../src/services/agent-listing-probe'

const INIT_RESULT = {
  jsonrpc: '2.0',
  id: 1,
  result: { protocolVersion: '2024-11-05', capabilities: {}, serverInfo: { name: 'fake', version: '1' } },
}

function stubFetch(body: string, contentType: string, status = 200) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(body, { status, headers: { 'content-type': contentType } })),
  )
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('probeListing / mcp', () => {
  it('接受 SSE（text/event-stream）形式的 initialize 响应', async () => {
    stubFetch(`event: message\ndata: ${JSON.stringify(INIT_RESULT)}\n\n`, 'text/event-stream')
    const r = await probeListing('https://example.com/mcp', 'mcp', { retries: 0 })
    expect(r.ok).toBe(true)
    expect(r.protocol).toBe('mcp')
  })

  it('仍然接受 application/json 形式的响应', async () => {
    stubFetch(JSON.stringify(INIT_RESULT), 'application/json')
    const r = await probeListing('https://example.com/mcp', 'mcp', { retries: 0 })
    expect(r.ok).toBe(true)
  })

  it('SSE 里含非 JSON 的 data 行时能跳过并取到合法 JSON', async () => {
    stubFetch(`event: ping\ndata: keep-alive\n\nevent: message\ndata: ${JSON.stringify(INIT_RESULT)}\n\n`, 'text/event-stream')
    const r = await probeListing('https://example.com/mcp', 'mcp', { retries: 0 })
    expect(r.ok).toBe(true)
  })

  it('一条 JSON 被拆成多行 data: 时能拼接解析', async () => {
    const json = JSON.stringify(INIT_RESULT)
    const cut = json.indexOf(',"result"')
    stubFetch(`event: message\ndata: ${json.slice(0, cut)}\ndata: ${json.slice(cut)}\n\n`, 'text/event-stream')
    const r = await probeListing('https://example.com/mcp', 'mcp', { retries: 0 })
    expect(r.ok).toBe(true)
  })

  it('SSE 连接保持不断开时，拿到首条消息后立即返回', async () => {
    const encoder = new TextEncoder()
    let cancelled = false
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(`event: message\ndata: ${JSON.stringify(INIT_RESULT)}\n\n`))
        // 故意不 close：模拟真实 MCP 服务器在返回 initialize 后保持连接
      },
      cancel() {
        cancelled = true
      },
    })
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } })),
    )

    const started = Date.now()
    const r = await probeListing('https://example.com/mcp', 'mcp', { retries: 0 })
    expect(r.ok).toBe(true)
    expect(Date.now() - started).toBeLessThan(1000)
    expect(cancelled).toBe(true)
  })

  it('非 JSON / 非 SSE 的响应仍判 INVALID_JSON', async () => {
    stubFetch('<html>not json</html>', 'text/html')
    const r = await probeListing('https://example.com/mcp', 'mcp', { retries: 0 })
    expect(r.ok).toBe(false)
    expect(r.error).toBe('INVALID_JSON')
  })

  it('缺少 result 字段判 MISSING_RESULT', async () => {
    stubFetch(JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -32601, message: 'nope' } }), 'application/json')
    const r = await probeListing('https://example.com/mcp', 'mcp', { retries: 0 })
    expect(r.ok).toBe(false)
    expect(r.error).toBe('MISSING_RESULT')
  })
})
