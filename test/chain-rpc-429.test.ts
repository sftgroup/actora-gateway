// Actora Gateway — RPC 429 退避重试单测。
// 覆盖：Retry-After 解析、指数退避 + equal jitter、env 策略解析，
// 以及 fetch 层「仅 429 重试、POST body 复用、耗尽后返回原始 429」。
import { describe, it, expect, vi, afterEach } from 'vitest'
import {
  compute429DelayMs,
  createRpcFetch429,
  parseRetryAfterMs,
  rpc429PolicyFromEnv,
  type Rpc429RetryPolicy,
} from '../src/services/chain-config'

const POLICY: Rpc429RetryPolicy = { maxRetries: 2, baseDelayMs: 100, maxDelayMs: 1000 }
const BODY = '{"jsonrpc":"2.0","id":1,"method":"eth_blockNumber","params":[]}'
const INIT: RequestInit = { method: 'POST', body: BODY, headers: { 'content-type': 'application/json' } }

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

type FetchSpec = number | { status: number; retryAfter?: string }

/** 安装 fetch stub，按调用次序返回给定状态码，并记录每次收到的 Request body。 */
function installFetch(specs: FetchSpec[]) {
  const bodies: string[] = []
  const fn = vi.fn(async (input: Request) => {
    bodies.push(await input.text())
    const spec = specs[bodies.length - 1]
    const status = typeof spec === 'number' ? spec : spec?.status ?? 500
    const headers: Record<string, string> = {}
    if (typeof spec === 'object' && spec?.retryAfter) headers['retry-after'] = spec.retryAfter
    return new Response('', { status, headers })
  })
  vi.stubGlobal('fetch', fn)
  return { fn, bodies }
}

describe('parseRetryAfterMs', () => {
  it('数字秒数 → 毫秒', () => {
    expect(parseRetryAfterMs('2')).toBe(2000)
    expect(parseRetryAfterMs('0')).toBe(0)
  })

  it('HTTP-date → 与当前时间差', () => {
    const now = Date.parse('2026-01-01T00:00:00Z')
    expect(parseRetryAfterMs('Thu, 01 Jan 2026 00:00:10 GMT', now)).toBe(10_000)
  })

  it('缺失 / 非法 → null', () => {
    expect(parseRetryAfterMs(null)).toBeNull()
    expect(parseRetryAfterMs('')).toBeNull()
    expect(parseRetryAfterMs('not-a-date')).toBeNull()
  })
})

describe('compute429DelayMs — 指数退避 + equal jitter', () => {
  const p: Rpc429RetryPolicy = { maxRetries: 3, baseDelayMs: 100, maxDelayMs: 1000 }

  it('attempt0 指数值 100 → rand 0 取 50，rand 1 取 100', () => {
    expect(compute429DelayMs(0, p, null, () => 0)).toBe(50)
    expect(compute429DelayMs(0, p, null, () => 1)).toBe(100)
  })

  it('attempt2 指数值 400 → rand 0.5 取 300', () => {
    expect(compute429DelayMs(2, p, null, () => 0.5)).toBe(300)
  })

  it('指数增长封顶 maxDelayMs（attempt10 → 1000）', () => {
    expect(compute429DelayMs(10, p, null, () => 1)).toBe(1000)
  })

  it('有 Retry-After → 直接采用并封顶', () => {
    expect(compute429DelayMs(0, p, '2', () => 0.5)).toBe(1000)
    expect(compute429DelayMs(0, p, '0', () => 0.5)).toBe(0)
  })
})

describe('rpc429PolicyFromEnv', () => {
  it('缺省 → 3 次 / 500ms / 2000ms', () => {
    expect(rpc429PolicyFromEnv({})).toEqual({ maxRetries: 3, baseDelayMs: 500, maxDelayMs: 2000 })
  })

  it('env 覆盖生效', () => {
    expect(
      rpc429PolicyFromEnv({
        RPC_429_MAX_RETRIES: '5',
        RPC_429_BASE_DELAY_MS: '250',
        RPC_429_MAX_DELAY_MS: '4000',
      }),
    ).toEqual({ maxRetries: 5, baseDelayMs: 250, maxDelayMs: 4000 })
  })

  it('非法值回退默认', () => {
    expect(rpc429PolicyFromEnv({ RPC_429_MAX_RETRIES: 'abc' }).maxRetries).toBe(3)
  })
})

describe('createRpcFetch429', () => {
  it('429 → 200：按退避重试，且每次请求 body 完整保留', async () => {
    const { fn, bodies } = installFetch([429, 200])
    const sleeps: number[] = []
    const fetch429 = createRpcFetch429({
      policy: POLICY,
      rand: () => 0,
      sleep: async (ms) => { sleeps.push(ms) },
    })

    const res = await fetch429('https://rpc.example', INIT)

    expect(res.status).toBe(200)
    expect(fn).toHaveBeenCalledTimes(2)
    expect(bodies).toEqual([BODY, BODY])
    expect(sleeps).toEqual([50]) // attempt0：100 * 0.5 + rand0 = 50
  })

  it('非 429（500）立即返回，不重试', async () => {
    const { fn } = installFetch([500])
    const fetch429 = createRpcFetch429({ policy: POLICY, sleep: async () => {} })

    const res = await fetch429('https://rpc.example', INIT)

    expect(res.status).toBe(500)
    expect(fn).toHaveBeenCalledTimes(1)
  })

  it('重试次数用尽后返回最后一个 429', async () => {
    const { fn } = installFetch([429, 429, 429])
    const fetch429 = createRpcFetch429({ policy: POLICY, rand: () => 0, sleep: async () => {} })

    const res = await fetch429('https://rpc.example', INIT)

    expect(res.status).toBe(429)
    // 首次 + maxRetries(2) = 3 次
    expect(fn).toHaveBeenCalledTimes(3)
  })

  it('Retry-After 作为本次等待（封顶 maxDelayMs）', async () => {
    installFetch([{ status: 429, retryAfter: '2' }, 200])
    const sleeps: number[] = []
    const fetch429 = createRpcFetch429({
      policy: POLICY, // maxDelayMs = 1000
      rand: () => 0.5,
      sleep: async (ms) => { sleeps.push(ms) },
    })

    const res = await fetch429('https://rpc.example', INIT)

    expect(res.status).toBe(200)
    expect(sleeps).toEqual([1000]) // Retry-After 2000ms 封顶到 1000
  })

  it('maxRetries=0 时不重试', async () => {
    const { fn } = installFetch([429])
    const fetch429 = createRpcFetch429({ policy: { ...POLICY, maxRetries: 0 }, sleep: async () => {} })

    const res = await fetch429('https://rpc.example', INIT)

    expect(res.status).toBe(429)
    expect(fn).toHaveBeenCalledTimes(1)
  })
})
