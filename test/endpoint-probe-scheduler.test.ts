// ---------------------------------------------------------------------------
// 端点探活调度器（069）单测
// ---------------------------------------------------------------------------
// 覆盖：
//   · 候选查询只取 a2a / mcp，且 live 过期或 failed 冷却到期才入列；
//   · 成功 → status=live + retry_after=null；失败 → failed + 24h 冷却；
//   · 探活抛错也按失败落库，不影响同批其它端点；
//   · 空候选不写库；单轮并发受控（最多 3 个同时在飞）；
//   · 刷新器只在主实例起 timer。
// ---------------------------------------------------------------------------

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

const queryMock = vi.hoisted(() => vi.fn())
const probeMock = vi.hoisted(() => vi.fn())
const recordMock = vi.hoisted(() => vi.fn())
const dispatchMock = vi.hoisted(() => vi.fn())

vi.mock('../src/lib/db', () => ({
  getPool: () => ({ query: queryMock }),
}))

vi.mock('../src/services/chain-data-reader', () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}))

vi.mock('../src/services/agent-listing-probe', () => ({
  probeListing: probeMock,
}))

vi.mock('../src/services/agent-spec', () => ({
  recordAgentEndpointProbe: recordMock,
}))

import {
  PROBE_INTERVAL_MS,
  listProbeCandidates,
  runProbeSweep,
  startEndpointProbeScheduler,
  stopEndpointProbeScheduler,
} from '../src/services/endpoint-probe-scheduler'
import { bindWebhooksPort } from '../src/shared/contracts'

function candidateRow(over: Record<string, unknown> = {}) {
  return {
    id: 1,
    chain: 'bsc',
    agent_id: 7,
    kind: 'a2a',
    url: 'https://a.example.com/card',
    status: 'live',
    ...over,
  }
}

const okProbe = { ok: true, protocol: 'a2a', latencyMs: 10, attempts: 1 }
const badProbe = { ok: false, protocol: 'a2a', latencyMs: 3000, attempts: 3, error: 'TIMEOUT' }

beforeEach(() => {
  queryMock.mockReset()
  probeMock.mockReset()
  recordMock.mockReset()
  dispatchMock.mockReset()
  queryMock.mockResolvedValue({ rows: [] })
  recordMock.mockResolvedValue(1)
  bindWebhooksPort({ dispatchEvent: dispatchMock })
})

afterEach(() => {
  stopEndpointProbeScheduler()
  delete process.env.NODE_APP_INSTANCE
  vi.useRealTimers()
})

describe('listProbeCandidates', () => {
  it('只取 a2a / mcp，live 过期或 failed 冷却到期', async () => {
    queryMock.mockResolvedValue({ rows: [candidateRow(), candidateRow({ id: 2, kind: 'mcp' })] })

    const list = await listProbeCandidates()

    expect(list).toEqual([
      { id: 1, chain: 'bsc', agentId: 7, kind: 'a2a', url: 'https://a.example.com/card', status: 'live' },
      { id: 2, chain: 'bsc', agentId: 7, kind: 'mcp', url: 'https://a.example.com/card', status: 'live' },
    ])

    const [sql, params] = queryMock.mock.calls[0]
    const text = String(sql)
    expect(text).toContain("status = 'live'")
    expect(text).toContain("status = 'failed'")
    expect(text).toContain('retry_after <= NOW()')
    expect(text).toContain('ORDER BY probed_at NULLS FIRST')
    expect(params[0]).toBe(PROBE_INTERVAL_MS)
    expect(params[2]).toEqual(['a2a', 'mcp'])
  })

  it('limit 至少为 1', async () => {
    await listProbeCandidates(0)

    expect(queryMock.mock.calls[0][1][1]).toBe(1)
  })
})

describe('runProbeSweep', () => {
  it('空候选 → 不写库、返回全 0', async () => {
    const result = await runProbeSweep()

    expect(result).toEqual({ probed: 0, live: 0, failed: 0 })
    expect(probeMock).not.toHaveBeenCalled()
    expect(recordMock).not.toHaveBeenCalled()
  })

  it('成功 → live 且清空冷却', async () => {
    queryMock.mockResolvedValue({ rows: [candidateRow()] })
    probeMock.mockResolvedValue(okProbe)

    const result = await runProbeSweep()

    expect(result).toEqual({ probed: 1, live: 1, failed: 0 })
    expect(probeMock).toHaveBeenCalledWith('https://a.example.com/card', 'a2a')
    expect(recordMock).toHaveBeenCalledWith(1, {
      status: 'live',
      probeResult: okProbe,
      retryAfter: null,
    })
  })

  it('失败 → failed + 24h 冷却', async () => {
    queryMock.mockResolvedValue({ rows: [candidateRow()] })
    probeMock.mockResolvedValue(badProbe)
    const before = Date.now()

    const result = await runProbeSweep()

    expect(result).toEqual({ probed: 1, live: 0, failed: 1 })
    const [, payload] = recordMock.mock.calls[0]
    expect(payload.status).toBe('failed')
    expect(payload.retryAfter).toBeInstanceOf(Date)
    expect((payload.retryAfter as Date).getTime()).toBeGreaterThanOrEqual(before + 24 * 3600 * 1000 - 5000)
  })

  it('探活抛错也按失败落库，同批其它端点照常完成', async () => {
    queryMock.mockResolvedValue({ rows: [candidateRow({ id: 1 }), candidateRow({ id: 2 })] })
    probeMock
      .mockRejectedValueOnce(new Error('ENOTFOUND'))
      .mockResolvedValueOnce(okProbe)

    const result = await runProbeSweep()

    expect(result).toEqual({ probed: 2, live: 1, failed: 1 })
    expect(recordMock).toHaveBeenCalledWith(1, expect.objectContaining({ status: 'failed' }))
    expect(recordMock).toHaveBeenCalledWith(2, expect.objectContaining({ status: 'live' }))
  })

  it('单批最多 3 个端点同时在飞', async () => {
    const rows = Array.from({ length: 7 }, (_, i) => candidateRow({ id: i + 1 }))
    queryMock.mockResolvedValue({ rows })

    let inFlight = 0
    let peak = 0
    probeMock.mockImplementation(async () => {
      inFlight += 1
      peak = Math.max(peak, inFlight)
      await new Promise((r) => setTimeout(r, 5))
      inFlight -= 1
      return okProbe
    })

    const result = await runProbeSweep()

    expect(result).toEqual({ probed: 7, live: 7, failed: 0 })
    expect(peak).toBeLessThanOrEqual(3)
  })
})

describe('状态迁移事件（070）', () => {
  it('live → failed 派发 endpoint.down', async () => {
    queryMock.mockResolvedValue({ rows: [candidateRow({ status: 'live' })] })
    probeMock.mockResolvedValue(badProbe)

    await runProbeSweep()

    expect(dispatchMock).toHaveBeenCalledTimes(1)
    const [event, payload] = dispatchMock.mock.calls[0]
    expect(event).toBe('endpoint.down')
    expect(payload).toMatchObject({
      chain: 'bsc',
      agentId: 7,
      endpointId: 1,
      kind: 'a2a',
      url: 'https://a.example.com/card',
      previousStatus: 'live',
      status: 'failed',
    })
    expect(payload.at).toEqual(expect.any(String))
  })

  it('failed → live 派发 endpoint.recovered', async () => {
    queryMock.mockResolvedValue({ rows: [candidateRow({ status: 'failed' })] })
    probeMock.mockResolvedValue(okProbe)

    await runProbeSweep()

    expect(dispatchMock).toHaveBeenCalledTimes(1)
    const [event, payload] = dispatchMock.mock.calls[0]
    expect(event).toBe('endpoint.recovered')
    expect(payload).toMatchObject({ previousStatus: 'failed', status: 'live' })
  })

  it('live → live 不派发（同态重探静默）', async () => {
    queryMock.mockResolvedValue({ rows: [candidateRow({ status: 'live' })] })
    probeMock.mockResolvedValue(okProbe)

    await runProbeSweep()

    expect(dispatchMock).not.toHaveBeenCalled()
  })

  it('failed → failed 不派发（避免每 24h 重复告警）', async () => {
    queryMock.mockResolvedValue({ rows: [candidateRow({ status: 'failed' })] })
    probeMock.mockResolvedValue(badProbe)

    await runProbeSweep()

    expect(dispatchMock).not.toHaveBeenCalled()
  })

  it('探活抛错且原为 live → 仍派发 endpoint.down', async () => {
    queryMock.mockResolvedValue({ rows: [candidateRow({ status: 'live' })] })
    probeMock.mockRejectedValue(new Error('ENOTFOUND'))

    await runProbeSweep()

    expect(dispatchMock).toHaveBeenCalledTimes(1)
    expect(dispatchMock.mock.calls[0][0]).toBe('endpoint.down')
    expect(dispatchMock.mock.calls[0][1]).toMatchObject({
      probe: { ok: false, error: 'ENOTFOUND' },
    })
  })
})

describe('startEndpointProbeScheduler', () => {
  it('非主实例不启动', async () => {
    process.env.NODE_APP_INSTANCE = '1'
    vi.useFakeTimers()

    startEndpointProbeScheduler()
    await vi.advanceTimersByTimeAsync(10 * 60_000)

    expect(queryMock).not.toHaveBeenCalled()
  })

  it('主实例每 5 分钟扫一轮', async () => {
    vi.useFakeTimers()

    startEndpointProbeScheduler()
    await vi.advanceTimersByTimeAsync(5 * 60_000)

    expect(queryMock).toHaveBeenCalledTimes(1)
    expect(String(queryMock.mock.calls[0][0])).toContain('FROM agent_endpoints')
  })
})
