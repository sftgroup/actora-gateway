// ---------------------------------------------------------------------------
// Actora Gateway — GET /api/v1/agents?source=sandbox（D1 沙盒分区）
// ---------------------------------------------------------------------------
// 口径：沙盒 Agent 进 marketplace 的独立分区，但**不并入主目录** —— 默认列表
// 行为不变（沙盒不可见），只有显式 `?source=sandbox` 才返回未上链的沙盒行。
// ---------------------------------------------------------------------------
import { describe, it, expect, beforeEach, vi } from 'vitest'
import express from 'express'
import request from 'supertest'

const queryMock = vi.hoisted(() => vi.fn())

vi.mock('../src/lib/db', () => ({
  getPool: () => ({ query: queryMock }),
}))

import agentsRouter from '../src/routes/agents'
import { agentReputationPort } from '../src/services/reputation-buckets'
import { bindAgentReputationPort } from '../src/shared/contracts'

const app = express()
app.use(express.json())
app.use('/api/v1/agents', agentsRouter)

function sandboxRow(id = -7) {
  return {
    chain: 'sandbox',
    id,
    owner: '0xOwner',
    name: 'Draft Agent',
    description: 'd',
    tags: [],
    capabilities: [],
    skills: [],
    is_active: true,
    source: 'sandbox',
    agent_created_at: '0',
    synced_at: null,
    created_at: '2026-11-01T00:00:00.000Z',
    updated_at: null,
    pricing_type: null,
    price_usd_cents: null,
    price_wei: null,
  }
}

/** 列表查询返回给定行，COUNT 查询返回总数，其余（声誉）返回空。 */
function withSandboxRows(rows: unknown[], total = rows.length) {
  queryMock.mockImplementation(async (sql: string) => {
    const s = String(sql)
    if (s.includes('COUNT(*) AS total')) return { rows: [{ total: String(total) }] }
    if (s.includes('FROM agents')) return { rows }
    return { rows: [] }
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  queryMock.mockResolvedValue({ rows: [] })
  bindAgentReputationPort(agentReputationPort)
})

describe('GET /api/v1/agents?source=sandbox', () => {
  it('只返回未上链、未上线的沙盒 Agent', async () => {
    withSandboxRows([sandboxRow()])

    const res = await request(app).get('/api/v1/agents?source=sandbox&pageSize=6')

    expect(res.status).toBe(200)
    expect(res.body.total).toBe(1)
    expect(res.body.agents).toHaveLength(1)
    expect(res.body.agents[0]).toMatchObject({ id: -7, chain: 'sandbox', source: 'sandbox' })

    const [sql, params] = queryMock.mock.calls[0]
    const text = String(sql)
    expect(text).toContain("agents.chain = 'sandbox'")
    expect(text).toContain("agents.source = 'sandbox'")
    expect(text).toContain('agents.is_active')
    expect(text).toContain('agents.superseded_by IS NULL')
    // 刻意不复用主目录可见性（沙盒没有 platform_agents / listing / endpoint）
    expect(text).not.toContain('platform_agents')
    expect(text).toContain('ORDER BY created_at DESC')
    expect(params).toEqual([6, 0])
  })

  it('忽略 chain 过滤（沙盒只有虚拟链域）', async () => {
    withSandboxRows([sandboxRow()])

    await request(app).get('/api/v1/agents?source=sandbox&chain=bsc')

    const [sql] = queryMock.mock.calls[0]
    expect(String(sql)).not.toContain('chain = $')
    expect(String(sql)).not.toContain('chain <> $')
  })

  it('默认列表（不传 source）仍排除沙盒', async () => {
    withSandboxRows([])

    const res = await request(app).get('/api/v1/agents')

    expect(res.status).toBe(200)
    const [sql] = queryMock.mock.calls[0]
    expect(String(sql)).toContain('platform_agents')
    expect(String(sql)).not.toContain("agents.source = 'sandbox'")
    expect(String(sql)).toContain('ORDER BY id DESC')
  })

  it('sort=reputation：按成功率 × 样本置信度加权排序，未观测靠后', async () => {
    withSandboxRows([])

    await request(app).get('/api/v1/agents?sort=reputation')

    const [sql] = queryMock.mock.calls[0]
    const text = String(sql)
    expect(text).toContain('agent_reputation_buckets')
    expect(text).toContain('LEAST(b.observation_count, 20)')
    expect(text).toContain('DESC NULLS LAST, id DESC')
  })

  it('沙盒分区忽略 sort=reputation（固定按 created_at）', async () => {
    withSandboxRows([sandboxRow()])

    await request(app).get('/api/v1/agents?source=sandbox&sort=reputation')

    const [sql] = queryMock.mock.calls[0]
    expect(String(sql)).toContain('ORDER BY created_at DESC')
    expect(String(sql)).not.toContain('agent_reputation_buckets')
  })
})

// ---------------------------------------------------------------------------
// ?owner= —— canonical IdentityRegistry 非 Enumerable，链上无法按 owner 枚举，
// 前端「我的 Agent」列表改由网关按 owner 过滤。
// ---------------------------------------------------------------------------
describe('GET /api/v1/agents?owner=', () => {
  it('按 owner 过滤（大小写不敏感：参数与 SQL 均用小写 owner）', async () => {
    withSandboxRows([sandboxRow()])

    const res = await request(app).get('/api/v1/agents?chain=base&owner=0xAbCdEf0000000000000000000000000000000001')

    expect(res.status).toBe(200)
    const [sql, params] = queryMock.mock.calls[0]
    expect(String(sql)).toContain('LOWER(owner) = $')
    expect(params).toContain('0xabcdef0000000000000000000000000000000001')
    // chain 过滤仍在（owner 不应放宽可见性/链过滤）
    expect(String(sql)).toContain('chain = $')
  })

  it('不传 owner 时不追加过滤条件', async () => {
    withSandboxRows([])

    await request(app).get('/api/v1/agents')

    const [sql] = queryMock.mock.calls[0]
    expect(String(sql)).not.toContain('LOWER(owner)')
  })
})
