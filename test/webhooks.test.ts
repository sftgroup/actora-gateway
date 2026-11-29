// Actora Gateway — 开发者 Webhook 单测（065）
// 覆盖：订阅创建（URL 安全校验 / 一次性 secret / 重复检测）、列表、撤销、
//       事件分发（订阅规则 + 事件幂等）、签名格式、失败退避。
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

const queryMock = vi.hoisted(() => vi.fn())

vi.mock('../src/lib/db', () => ({ getPool: () => ({ query: queryMock }) }))

import {
  createWebhookEndpoint,
  dispatchEvent,
  flushDueDeliveries,
  listWebhookEndpoints,
  payloadHashOf,
  revokeWebhookEndpoint,
  signPayload,
} from '../src/services/webhooks'

const ENDPOINT_ROW = {
  id: '22222222-2222-4222-8222-222222222222',
  owner: '0xowner',
  chain: '*',
  agent_id: null,
  url: 'https://dev.example.com/hook',
  events: ['receipt.created'],
  active: true,
  failure_count: 0,
  last_error: '',
  last_success_at: null,
  created_at: '2026-10-30T00:00:00.000Z',
}

let fetchMock: ReturnType<typeof vi.fn>

beforeEach(() => {
  queryMock.mockReset()
  fetchMock = vi.fn()
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('signPayload', () => {
  it('输出 t=...,v1=<64 hex> 且对 body 敏感', () => {
    const sig = signPayload('whsec_x', 1700000000, '{"a":1}')
    expect(sig).toMatch(/^t=1700000000,v1=[0-9a-f]{64}$/)
    expect(signPayload('whsec_x', 1700000000, '{"a":2}')).not.toBe(sig)
  })

  it('payloadHashOf 稳定', () => {
    expect(payloadHashOf({ a: 1 })).toBe(payloadHashOf({ a: 1 }))
    expect(payloadHashOf({ a: 1 })).not.toBe(payloadHashOf({ a: 2 }))
  })
})

describe('createWebhookEndpoint', () => {
  it('https 地址 → 创建成功，返回一次性 secret 与默认事件', async () => {
    queryMock.mockImplementation(async (sql: string) => {
      const s = String(sql)
      if (s.includes('COUNT(*)')) return { rows: [{ total: 0 }] }
      if (s.includes('INSERT INTO webhook_endpoints')) return { rows: [ENDPOINT_ROW], rowCount: 1 }
      return { rows: [], rowCount: 0 }
    })

    const result = await createWebhookEndpoint({ owner: '0xowner', url: ENDPOINT_ROW.url })

    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.secret).toMatch(/^whsec_[0-9a-f]{48}$/)
      expect(result.endpoint.id).toBe(ENDPOINT_ROW.id)
    }
    const insert = queryMock.mock.calls.find(([sql]) => String(sql).includes('INSERT INTO webhook_endpoints'))
    expect((insert![1] as unknown[])[6]).toEqual(['receipt.created'])
  })

  it('显式订阅端点事件 → 按请求落库（070）', async () => {
    queryMock.mockImplementation(async (sql: string) => {
      const s = String(sql)
      if (s.includes('COUNT(*)')) return { rows: [{ total: 0 }] }
      if (s.includes('INSERT INTO webhook_endpoints')) {
        return { rows: [{ ...ENDPOINT_ROW, events: ['endpoint.down', 'endpoint.recovered'] }], rowCount: 1 }
      }
      return { rows: [], rowCount: 0 }
    })

    const result = await createWebhookEndpoint({
      owner: '0xowner',
      url: ENDPOINT_ROW.url,
      events: ['endpoint.down', 'endpoint.recovered'],
    })

    expect(result.ok).toBe(true)
    const insert = queryMock.mock.calls.find(([sql]) => String(sql).includes('INSERT INTO webhook_endpoints'))
    expect((insert![1] as unknown[])[6]).toEqual(['endpoint.down', 'endpoint.recovered'])
  })

  it('未知事件 → INVALID_EVENTS，不写库', async () => {
    const result = await createWebhookEndpoint({
      owner: '0xowner',
      url: ENDPOINT_ROW.url,
      events: ['agent.hacked'],
    })

    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.code).toBe('INVALID_EVENTS')
      expect(result.message).toContain('agent.hacked')
    }
    expect(queryMock).not.toHaveBeenCalled()
  })

  it('非 https（非 localhost）→ 拒绝，不写库', async () => {
    const result = await createWebhookEndpoint({ owner: '0xowner', url: 'http://example.com/hook' })

    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.code).toBe('INVALID_URL')
    expect(queryMock).not.toHaveBeenCalled()
  })

  it('私网地址 → 拒绝', async () => {
    const result = await createWebhookEndpoint({ owner: '0xowner', url: 'https://192.168.1.10/hook' })
    expect(result.ok).toBe(false)
  })

  it('同一 owner + url 已存在 → ENDPOINT_EXISTS', async () => {
    queryMock.mockImplementation(async (sql: string) => {
      const s = String(sql)
      if (s.includes('COUNT(*)')) return { rows: [{ total: 0 }] }
      return { rows: [], rowCount: 0 }
    })

    const result = await createWebhookEndpoint({ owner: '0xowner', url: ENDPOINT_ROW.url })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.code).toBe('ENDPOINT_EXISTS')
  })

  it('超过 20 个活跃订阅 → TOO_MANY_ENDPOINTS', async () => {
    queryMock.mockResolvedValue({ rows: [{ total: 20 }], rowCount: 1 })

    const result = await createWebhookEndpoint({ owner: '0xowner', url: ENDPOINT_ROW.url })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.code).toBe('TOO_MANY_ENDPOINTS')
  })
})

describe('listWebhookEndpoints / revokeWebhookEndpoint', () => {
  it('列表不含 secret', async () => {
    queryMock.mockResolvedValue({ rows: [ENDPOINT_ROW], rowCount: 1 })
    const list = await listWebhookEndpoints('0xowner')

    expect(list).toHaveLength(1)
    expect(list[0]).toMatchObject({ id: ENDPOINT_ROW.id, url: ENDPOINT_ROW.url, active: true })
    expect(Object.keys(list[0])).not.toContain('secret')
    expect(String(queryMock.mock.calls[0][0])).toContain('LOWER(owner) = LOWER($1)')
  })

  it('撤销按 owner 隔离，未命中返回 false', async () => {
    queryMock.mockResolvedValueOnce({ rows: [], rowCount: 1 })
    expect(await revokeWebhookEndpoint('0xowner', ENDPOINT_ROW.id)).toBe(true)

    queryMock.mockResolvedValueOnce({ rows: [], rowCount: 0 })
    expect(await revokeWebhookEndpoint('0xowner', ENDPOINT_ROW.id)).toBe(false)
  })
})

describe('dispatchEvent', () => {
  it('无订阅者 → 0，不投递', async () => {
    queryMock.mockResolvedValue({ rows: [], rowCount: 0 })
    expect(await dispatchEvent('receipt.created', { chain: 'bsc', agentId: 7 })).toBe(0)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('命中订阅 → 入队并带签名投递', async () => {
    queryMock.mockImplementation(async (sql: string) => {
      const s = String(sql)
      if (s.includes('FROM webhook_endpoints') && s.includes('ANY(events)')) {
        return { rows: [{ id: ENDPOINT_ROW.id, owner: '0xowner', url: ENDPOINT_ROW.url, secret: 'whsec_abc' }] }
      }
      if (s.includes('INSERT INTO webhook_deliveries')) return { rows: [{ id: '11' }], rowCount: 1 }
      return { rows: [], rowCount: 0 }
    })
    fetchMock.mockResolvedValue({ ok: true, status: 200, text: async () => 'ok' })

    const queued = await dispatchEvent('receipt.created', {
      receiptId: 'r1', chain: 'bsc', agentId: 7, status: 'ok',
    })

    expect(queued).toBe(1)
    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe(ENDPOINT_ROW.url)
    expect(init.method).toBe('POST')
    expect(init.redirect).toBe('manual')
    expect(init.headers['X-Actora-Event']).toBe('receipt.created')
    expect(init.headers['X-Actora-Signature']).toMatch(/^t=\d+,v1=[0-9a-f]{64}$/)

    const delivered = queryMock.mock.calls.find(([sql]) => String(sql).includes("status = 'delivered'"))
    expect(delivered).toBeTruthy()
  })

  it('同一载荷重复派发 → 投递表幂等（不重复入队）', async () => {
    queryMock.mockImplementation(async (sql: string) => {
      const s = String(sql)
      if (s.includes('FROM webhook_endpoints') && s.includes('ANY(events)')) {
        return { rows: [{ id: ENDPOINT_ROW.id, owner: '0xowner', url: ENDPOINT_ROW.url, secret: 'whsec_abc' }] }
      }
      return { rows: [], rowCount: 0 } // INSERT ... DO NOTHING 无返回
    })

    expect(await dispatchEvent('receipt.created', { receiptId: 'r1', chain: 'bsc', agentId: 7 })).toBe(0)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('投递失败 → 记 attempts 与 next_retry_at，状态仍 pending', async () => {
    queryMock.mockImplementation(async (sql: string) => {
      const s = String(sql)
      if (s.includes('FROM webhook_endpoints') && s.includes('ANY(events)')) {
        return { rows: [{ id: ENDPOINT_ROW.id, owner: '0xowner', url: ENDPOINT_ROW.url, secret: 'whsec_abc' }] }
      }
      if (s.includes('INSERT INTO webhook_deliveries')) return { rows: [{ id: '12' }], rowCount: 1 }
      return { rows: [], rowCount: 0 }
    })
    fetchMock.mockRejectedValue(new Error('ECONNREFUSED'))

    await dispatchEvent('receipt.created', { receiptId: 'r2', chain: 'bsc', agentId: 7 })

    const update = queryMock.mock.calls.find(([sql]) => String(sql).includes('last_status_code = $4'))
    expect(update).toBeTruthy()
    const params = update![1] as unknown[]
    expect(params[1]).toBe('pending')
    expect(params[2]).toBe(1)
    expect(params[5]).toBeInstanceOf(Date)
  })

  it('传 owner → 只匹配该 owner 的订阅（用户级告警不广播）', async () => {
    queryMock.mockResolvedValue({ rows: [], rowCount: 0 })

    await dispatchEvent(
      'order.grant_failed',
      { intentId: 'pack-1', tenantId: 't1' },
      { owner: '0xAbC' },
    )

    const select = queryMock.mock.calls.find(([sql]) =>
      String(sql).includes('FROM webhook_endpoints'),
    )
    expect(select).toBeTruthy()
    expect(String(select![0])).toContain('LOWER(owner) = LOWER($4)')
    expect((select![1] as unknown[])[3]).toBe('0xAbC')
  })
})

describe('flushDueDeliveries', () => {
  it('拉取到期投递并重试；达到上限置 failed', async () => {
    queryMock.mockImplementation(async (sql: string) => {
      const s = String(sql)
      if (s.includes('JOIN webhook_endpoints')) {
        return {
          rows: [{
            id: '21', endpoint_id: ENDPOINT_ROW.id, event: 'receipt.created',
            payload: { receiptId: 'r3' }, attempts: 3, url: ENDPOINT_ROW.url, secret: 'whsec_abc',
          }],
        }
      }
      return { rows: [], rowCount: 0 }
    })
    fetchMock.mockResolvedValue({ ok: false, status: 500, text: async () => 'boom' })

    expect(await flushDueDeliveries()).toBe(1)

    const update = queryMock.mock.calls.find(([sql]) => String(sql).includes('last_status_code = $4'))
    const params = update![1] as unknown[]
    expect(params[1]).toBe('failed')
    expect(params[2]).toBe(4)
    expect(params[5]).toBeNull()
  })
})
