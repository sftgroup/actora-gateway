// ---------------------------------------------------------------------------
// Actora Gateway — 一源多发发布器单测（075）
// ---------------------------------------------------------------------------
// 覆盖：
//   · 单一描述源 → 各渠道物料（a2a / mcp / cursor / x402 / 人工三渠道）；
//   · blocked 与原因（无端点 / 无收款地址）；failed 端点不算可用；
//   · slug 生成；agent 不存在 → 404。
// ---------------------------------------------------------------------------
import { describe, it, expect, beforeEach, vi } from 'vitest'
import express from 'express'
import request from 'supertest'

const queryMock = vi.hoisted(() => vi.fn())
const getAgentSpecMock = vi.hoisted(() => vi.fn())
const listAgentEndpointsMock = vi.hoisted(() => vi.fn())
const resolveAgentPayeeMock = vi.hoisted(() => vi.fn())

vi.mock('../src/lib/db', () => ({
  getPool: () => ({ query: queryMock }),
}))

vi.mock('../src/services/agent-spec', () => ({
  getAgentSpec: getAgentSpecMock,
  listAgentEndpoints: listAgentEndpointsMock,
}))

vi.mock('../src/services/agent-payout', () => ({
  resolveAgentPayee: resolveAgentPayeeMock,
}))

import { buildPublishPlan, slugifyAgent } from '../src/services/agent-publisher'
import publishRouter from '../src/routes/agent-publish'

const app = express()
app.use('/api/v1/agents', publishRouter)

const AGENT_ROW = { name: 'Agent Zero', description: '链上元数据描述', owner: '0xOwner' }

function endpoint(kind: string, url: string, status = 'live', isPrimary = true) {
  return { id: 1, chain: 'bsc', agentId: 7, kind, url, protocolVersion: '1.0', isPrimary, status }
}

function target(plan: { targets: { id: string; status: string; reason?: string; artifact: any }[] }, id: string) {
  const found = plan.targets.find((t) => t.id === id)
  if (!found) throw new Error(`missing target ${id}`)
  return found
}

beforeEach(() => {
  queryMock.mockReset()
  getAgentSpecMock.mockReset()
  listAgentEndpointsMock.mockReset()
  resolveAgentPayeeMock.mockReset()

  queryMock.mockResolvedValue({ rows: [AGENT_ROW] })
  getAgentSpecMock.mockResolvedValue(null)
  listAgentEndpointsMock.mockResolvedValue([])
  resolveAgentPayeeMock.mockResolvedValue(null)
})

describe('slugifyAgent', () => {
  it('英文名转 kebab，中文名回落 agent-<id>', () => {
    expect(slugifyAgent('My Agent!!', 7)).toBe('my-agent')
    expect(slugifyAgent('链上助手', 7)).toBe('agent-7')
    expect(slugifyAgent('', -2)).toBe('agent--2')
  })
})

describe('buildPublishPlan', () => {
  it('agent 不存在 → null，且不再读 spec', async () => {
    queryMock.mockResolvedValue({ rows: [] })

    const plan = await buildPublishPlan('bsc', 999)

    expect(plan).toBeNull()
    expect(getAgentSpecMock).not.toHaveBeenCalled()
  })

  it('无 spec / 端点 / 收款地址：自动渠道全 blocked，人工渠道可复制', async () => {
    const plan = (await buildPublishPlan('bsc', 7))!

    expect(plan.agent.name).toBe('Agent Zero')
    expect(plan.agent.origin).toBe('none')

    expect(target(plan, 'a2a')).toMatchObject({ status: 'blocked', reason: 'NO_A2A_ENDPOINT' })
    expect(target(plan, 'mcp')).toMatchObject({ status: 'blocked', reason: 'NO_MCP_ENDPOINT' })
    expect(target(plan, 'cursor')).toMatchObject({ status: 'blocked', reason: 'NO_MCP_ENDPOINT' })
    expect(target(plan, 'x402')).toMatchObject({ status: 'blocked', reason: 'NO_PAYOUT_ADDRESS' })

    expect(target(plan, 'openai')).toMatchObject({ status: 'ready', mode: 'manual' })
    expect(String(target(plan, 'openai').artifact.text)).toContain('Agent Zero')
  })

  it('有 live 端点与收款地址：a2a / mcp / cursor / x402 全部 ready', async () => {
    getAgentSpecMock.mockResolvedValue({
      name: 'Helper',
      description: 'desc',
      tags: ['defi'],
      origin: 'declared',
      card: { skills: ['swap'], capabilities: ['read'] },
    })
    listAgentEndpointsMock.mockResolvedValue([
      endpoint('a2a', 'https://a.example/.well-known'),
      endpoint('mcp', 'https://m.example/mcp'),
    ])
    resolveAgentPayeeMock.mockResolvedValue({ payTo: '0xPay', source: 'configured' })

    const plan = (await buildPublishPlan('bsc', 7))!

    expect(plan.agent.name).toBe('Helper')
    expect(plan.agent.origin).toBe('declared')

    expect(target(plan, 'a2a').artifact).toMatchObject({
      endpoint: 'https://a.example/.well-known',
      agentCard: { url: 'https://a.example/.well-known', skills: ['swap'] },
    })
    expect(target(plan, 'mcp').artifact).toEqual({ mcpServers: { helper: { url: 'https://m.example/mcp' } } })
    expect(target(plan, 'cursor').artifact).toMatchObject({ mcpServers: { helper: { url: 'https://m.example/mcp' } } })
    expect(target(plan, 'x402')).toMatchObject({ status: 'ready' })
    expect(target(plan, 'x402').artifact).toMatchObject({ payTo: '0xPay', chain: 'bsc', agentId: 7 })
  })

  it('failed 端点不算可用；非主端点也可作为物料来源', async () => {
    listAgentEndpointsMock.mockResolvedValue([
      endpoint('a2a', 'https://dead.example', 'failed', true),
      endpoint('mcp', 'https://ok.example/mcp', 'live', false),
    ])

    const plan = (await buildPublishPlan('bsc', 7))!

    expect(target(plan, 'a2a')).toMatchObject({ status: 'blocked', reason: 'NO_A2A_ENDPOINT' })
    expect(target(plan, 'mcp')).toMatchObject({ status: 'ready' })
  })
})

describe('GET /api/v1/agents/:chain/:agentId/publish-plan', () => {
  it('非法 chain / agentId → 400', async () => {
    const badChain = await request(app).get('/api/v1/agents/solana/7/publish-plan')
    expect(badChain.status).toBe(400)
    expect(badChain.body.error).toBe('INVALID_CHAIN')

    const badId = await request(app).get('/api/v1/agents/bsc/0/publish-plan')
    expect(badId.status).toBe(400)
    expect(badId.body.error).toBe('INVALID_AGENT_ID')
  })

  it('agent 不存在 → 404', async () => {
    queryMock.mockResolvedValue({ rows: [] })

    const res = await request(app).get('/api/v1/agents/bsc/999/publish-plan')

    expect(res.status).toBe(404)
    expect(res.body.error).toBe('AGENT_NOT_FOUND')
  })

  it('正常返回计划（自营负 ID 同样支持）', async () => {
    queryMock.mockResolvedValue({ rows: [{ ...AGENT_ROW, owner: '0xPlatform' }] })

    const res = await request(app).get('/api/v1/agents/central/-2/publish-plan')

    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({ chain: 'central', agentId: -2 })
    expect(res.body.targets).toHaveLength(7)
  })
})
