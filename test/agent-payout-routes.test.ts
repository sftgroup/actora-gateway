// 路由层：`/agents/:chain/:agentId/{payout,platform-llm}` 的 `:chain` 解析。
// 关键回归：中心化 Agent（负 ID）允许传 `central` 作为占位链——此前只认
// bsc/ethereum/base，控制台配收款地址 / 平台兜底会直接 400。
import { beforeEach, describe, expect, it, vi } from 'vitest'
import express from 'express'
import request from 'supertest'

const queryMock = vi.hoisted(() => vi.fn())
const cfg = vi.hoisted(() => ({ x402PayTo: '0x9999999999999999999999999999999999999999' }))

vi.mock('../src/lib/db', () => ({ getPool: () => ({ query: queryMock }) }))
vi.mock('../src/config', () => ({ config: cfg }))
vi.mock('../src/services/chain-data-reader', () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}))

import payoutRouter from '../src/routes/agent-payout'
import { clearAgentPayoutCache } from '../src/services/agent-payout'

const app = express()
app.use(express.json())
app.use('/api/v1/agents', payoutRouter)

const OWNER = '0x1111111111111111111111111111111111111111'
const CUSTOM = '0x2222222222222222222222222222222222222222'

beforeEach(() => {
  vi.clearAllMocks()
  clearAgentPayoutCache()
  cfg.x402PayTo = '0x9999999999999999999999999999999999999999'
  queryMock.mockResolvedValue({ rows: [] })
})

describe('GET /:chain/:agentId/payout — central 占位链', () => {
  it('central + 负 ID → 200，回显 chain=central 并读到已配置地址', async () => {
    queryMock.mockResolvedValue({ rows: [{ payout_address: CUSTOM, owner: OWNER }] })

    const res = await request(app).get('/api/v1/agents/central/-5/payout')

    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({
      chain: 'central',
      agentId: -5,
      payoutAddress: CUSTOM,
      source: 'configured',
    })
  })

  it('central + 正 ID → 400（链与 ID 必须匹配，不得落错行）', async () => {
    const res = await request(app).get('/api/v1/agents/central/5/payout')

    expect(res.status).toBe(400)
    expect(res.body.error).toBe('INVALID_PARAMS')
    expect(queryMock).not.toHaveBeenCalled()
  })

  it('未知链 → 400', async () => {
    const res = await request(app).get('/api/v1/agents/solana/5/payout')

    expect(res.status).toBe(400)
    expect(res.body.error).toBe('INVALID_PARAMS')
  })

  it('bsc + 正 ID → 200（普通链上 agent 不受影响）', async () => {
    const res = await request(app).get('/api/v1/agents/bsc/5/payout')

    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({ chain: 'bsc', agentId: 5 })
  })
})

describe('GET /:chain/:agentId/platform-llm — central 占位链', () => {
  it('central + 负 ID → 200，按 central 行查询并回显开关', async () => {
    queryMock.mockResolvedValue({
      rows: [{ use_platform_llm: true, platform_llm_model: null, platform_llm_daily_limit: 0 }],
    })

    const res = await request(app).get('/api/v1/agents/central/-5/platform-llm')

    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({ chain: 'central', agentId: -5, enabled: true, dailyLimit: 0 })
    expect(queryMock.mock.calls[0][1]).toEqual(['central', -5])
  })

  it('central + 负 ID 未命中 → 404', async () => {
    const res = await request(app).get('/api/v1/agents/central/-404/platform-llm')

    expect(res.status).toBe(404)
    expect(res.body.error).toBe('AGENT_NOT_FOUND')
  })

  it('central + 正 ID → 400', async () => {
    const res = await request(app).get('/api/v1/agents/central/5/platform-llm')

    expect(res.status).toBe(400)
    expect(res.body.error).toBe('INVALID_PARAMS')
  })
})
