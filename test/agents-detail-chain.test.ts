// Actora Gateway — GET /api/v1/agents/:id 多链查找单测。
// 覆盖：缺省不带 chain 时跨链查找（BSC/Base 不再 404，托管对话取上下文即此路径）、
// 显式 chain 精确命中、非法 chain 回退跨链分支、跨链均未命中 404。
import { describe, it, expect, beforeEach, vi } from 'vitest'
import express from 'express'
import request from 'supertest'

const queryMock = vi.hoisted(() => vi.fn())

vi.mock('../src/lib/db', () => ({
  getPool: () => ({ query: queryMock }),
}))

import agentsRouter from '../src/routes/agents'

const app = express()
app.use(express.json())
app.use('/api/v1/agents', agentsRouter)

const CHAIN_PRIORITY = ['oxachain', 'central', 'bsc', 'ethereum', 'base']

function row(chain: string, id: number, source = 'chain') {
  return {
    chain,
    id,
    owner: '0xOwner',
    name: `${chain} agent`,
    description: 'd',
    tags: [],
    capabilities: [],
    skills: [],
    is_active: true,
    source,
    agent_created_at: '0',
    token_uri: 'data:application/json;base64,e30=',
    metadata_json: { name: `${chain} agent` },
    synced_at: null,
    created_at: null,
    updated_at: null,
  }
}

/** 详情查询（含 FROM agents WHERE id = $1）返回给定行，其余查询返回空。 */
function hitAgent(agentRow: Record<string, unknown>) {
  queryMock.mockImplementation(async (sql: string) =>
    String(sql).includes('FROM agents WHERE id = $1')
      ? { rows: [agentRow] }
      : { rows: [] }
  )
}

beforeEach(() => {
  vi.clearAllMocks()
  queryMock.mockResolvedValue({ rows: [] })
})

describe('GET /api/v1/agents/:id — 缺省跨链查找', () => {
  it('BSC 的 agent 不带 chain 也能命中（此前 404）', async () => {
    hitAgent(row('bsc', 2))

    const res = await request(app).get('/api/v1/agents/2')

    expect(res.status).toBe(200)
    expect(res.body.chain).toBe('bsc')
    // 走跨链分支：按优先级数组排序，参数第二项即优先级
    const [sql, params] = queryMock.mock.calls[0]
    expect(String(sql)).toContain('array_position')
    expect(String(sql)).not.toContain("chain IN ('oxachain'")
    expect(params).toEqual([2, CHAIN_PRIORITY])
  })

  it('central（负 ID）缺省仍命中', async () => {
    hitAgent(row('central', -2, 'central'))

    const res = await request(app).get('/api/v1/agents/-2')

    expect(res.status).toBe(200)
    expect(res.body.chain).toBe('central')
  })

  it('跨链均未命中 → 404', async () => {
    const res = await request(app).get('/api/v1/agents/999')

    expect(res.status).toBe(404)
    expect(res.body.error).toBe('Agent not found')
  })
})

describe('GET /api/v1/agents/:id — 显式 chain', () => {
  it('带 chain 时精确命中（不做跨链排序）', async () => {
    hitAgent(row('bsc', 2))

    const res = await request(app).get('/api/v1/agents/2?chain=bsc')

    expect(res.status).toBe(200)
    const [sql, params] = queryMock.mock.calls[0]
    expect(String(sql)).toContain('chain = $2')
    expect(String(sql)).not.toContain('array_position')
    expect(params).toEqual([2, 'bsc'])
  })

  it('非法 chain 回退跨链分支（不报 400）', async () => {
    hitAgent(row('oxachain', 2))

    const res = await request(app).get('/api/v1/agents/2?chain=solana')

    expect(res.status).toBe(200)
    expect(String(queryMock.mock.calls[0][0])).toContain('array_position')
  })
})
