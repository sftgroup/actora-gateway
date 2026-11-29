// Actora Gateway — U2 SSE 不截断单测（P4-2）
// 覆盖 chat-tasks（/api/v1/tasks/:taskId/events）：
//   · 自控 flushHeaders 后的 SSE 头（event-stream / no-transform / X-Accel-Buffering: no）
//   · 不设 Content-Encoding（禁压缩）
//   · 多 chunk（含事件被切断）逐字节完整下发，不截断
import { describe, it, expect, beforeEach, vi } from 'vitest'
import express, { type NextFunction, type Request, type Response } from 'express'
import request from 'supertest'

const proxyMock = vi.hoisted(() => ({
  streamTaskEvents: vi.fn(),
}))

vi.mock('../src/services/conversation-proxy', () => ({
  getConversationProxy: () => proxyMock,
}))

vi.mock('../src/lib/db', () => ({
  getPool: () => ({ query: vi.fn(async () => ({ rows: [] })) }),
}))

import { tasksRouter } from '../src/routes/chat-tasks'

const CHUNKS = [
  'data: {"seq":1,"type":"text","payload":{"type":"text","content":"hel',
  'lo"}}\n\ndata: {"seq":2,"type":"text","payload":{"type":"text","content":" world"}}\n\n',
  'data: {"seq":3,"type":"done","payload":{"type":"done","usage":{"totalTokens":3,"promptTokens":2,"completionTokens":1},"llmSource":"byok"}}\n\n',
]

function stubUpstream(chunks: string[]): globalThis.Response {
  const encoder = new TextEncoder()
  return new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      chunks.forEach((c) => controller.enqueue(encoder.encode(c)))
      controller.close()
    },
  }), { status: 200 })
}

const app = express()
app.use(express.json())
app.use((req: Request, _res: Response, next: NextFunction) => {
  ;(req as Request & { tenant?: { id: string; walletAddress: string } }).tenant =
    { id: 't1', walletAddress: '0xTenant' }
  next()
})
// 与 U2 组合根同形态：显式全路径挂载 tasksRouter。
app.use('/api/v1/tasks', tasksRouter)

beforeEach(() => {
  proxyMock.streamTaskEvents.mockReset()
})

describe('U2 SSE：/api/v1/tasks/:taskId/events', () => {
  it('SSE 头齐全（禁缓冲/禁转换/不压缩），且多 chunk 流逐字节不截断', async () => {
    proxyMock.streamTaskEvents.mockResolvedValue(stubUpstream(CHUNKS))

    const res = await request(app).get('/api/v1/tasks/t1/events')

    expect(res.status).toBe(200)
    expect(res.headers['content-type']).toContain('text/event-stream')
    expect(res.headers['cache-control']).toBe('no-cache, no-transform')
    expect(res.headers['x-accel-buffering']).toBe('no')
    // 禁压缩：不得出现 Content-Encoding。
    expect(res.headers['content-encoding']).toBeUndefined()

    // 不截断：正文与上游 chunk 拼接完全一致（含被切断的 text 事件）。
    expect(res.text).toBe(CHUNKS.join(''))
    expect(res.text).toContain('"content":"hello"')
  })
})
