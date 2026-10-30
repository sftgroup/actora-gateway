// Actora Gateway — AgentSpec / agent_endpoints 服务单测（064）
// 覆盖：卡片生成、spec 读取映射、declared 覆盖、derived 派生刷新（不覆盖 declared）、
//       端点映射、主端点降级、批量状态更新。
import { describe, it, expect, beforeEach, vi } from 'vitest'

const queryMock = vi.hoisted(() => vi.fn())

vi.mock('../src/lib/db', () => ({
  getPool: () => ({ query: queryMock }),
}))

import {
  buildAgentCard,
  declareAgentSpecTags,
  delistOtherAgentEndpoints,
  getAgentSpec,
  listAgentEndpoints,
  recordAgentEndpointProbe,
  setAgentEndpointStatus,
  syncAgentSpecFromAgent,
  upsertAgentEndpoint,
  upsertAgentSpec,
} from '../src/services/agent-spec'

const specRow = {
  chain: 'bsc',
  agent_id: 7,
  spec_version: '1.0',
  name: 'demo',
  description: 'd',
  category: 'defi',
  tags: ['a'],
  capabilities: ['c'],
  skills: ['s'],
  card: { name: 'demo' },
  origin: 'derived',
  updated_by: '0xowner',
  created_at: 't1',
  updated_at: 't2',
}

const endpointRow = {
  id: '3',
  chain: 'bsc',
  agent_id: 7,
  kind: 'a2a',
  url: 'https://agent.example.com/.well-known/agent.json',
  protocol_version: '',
  is_primary: true,
  status: 'live',
  probe_result: { ok: true },
  probed_at: 't3',
  retry_after: null,
}

beforeEach(() => {
  vi.clearAllMocks()
  queryMock.mockReset()
  queryMock.mockResolvedValue({ rows: [], rowCount: 0 })
})

describe('buildAgentCard', () => {
  it('默认补齐 A2A 卡片最小字段，并允许 card 覆盖', () => {
    const card = buildAgentCard({
      name: 'demo',
      description: 'd',
      skills: ['s'],
      capabilities: ['c'],
      card: { url: 'https://x.example.com' },
    })
    expect(card).toMatchObject({
      name: 'demo',
      description: 'd',
      version: '1.0',
      skills: ['s'],
      capabilities: ['c'],
      defaultInputModes: ['text/plain'],
      defaultOutputModes: ['text/plain'],
      url: 'https://x.example.com',
    })
  })
})

describe('getAgentSpec', () => {
  it('命中时映射为 camelCase', async () => {
    queryMock.mockResolvedValue({ rows: [specRow] })

    const spec = await getAgentSpec('bsc', 7)

    expect(spec).toMatchObject({
      chain: 'bsc',
      agentId: 7,
      specVersion: '1.0',
      name: 'demo',
      category: 'defi',
      card: { name: 'demo' },
      origin: 'derived',
      updatedBy: '0xowner',
    })
  })

  it('未命中返回 null', async () => {
    expect(await getAgentSpec('bsc', 99)).toBeNull()
  })
})

describe('upsertAgentSpec', () => {
  it('默认写入 origin=declared，并把卡片作为 JSON 参数', async () => {
    queryMock.mockResolvedValue({ rows: [{ ...specRow, origin: 'declared' }] })

    const spec = await upsertAgentSpec({
      chain: 'bsc',
      agentId: 7,
      name: 'demo',
      description: 'd',
      tags: ['a'],
      updatedBy: '0xowner',
    })

    expect(spec.origin).toBe('declared')
    const [sql, params] = queryMock.mock.calls[0]
    expect(String(sql)).toContain('INSERT INTO agent_specs')
    expect(params[0]).toBe('bsc')
    expect(params[1]).toBe(7)
    expect(params[3]).toBe('demo')
    expect(JSON.parse(String(params[9]))).toMatchObject({ name: 'demo', version: '1.0' })
    expect(params[10]).toBe('declared')
  })
})

describe('syncAgentSpecFromAgent', () => {
  it('agent 不存在 → null 且不写 spec', async () => {
    queryMock.mockImplementation(async (sql: string) =>
      String(sql).includes('FROM agents') ? { rows: [] } : { rows: [specRow] },
    )

    expect(await syncAgentSpecFromAgent('bsc', 7)).toBeNull()
    expect(queryMock).toHaveBeenCalledTimes(1)
  })

  it('派生刷新只写 origin=derived 的行（不覆盖开发者声明）', async () => {
    queryMock.mockImplementation(async (sql: string) => {
      const s = String(sql)
      if (s.includes('FROM agents')) {
        return { rows: [{ name: 'demo', description: 'd', category: 'defi', tags: ['a'], capabilities: [], skills: [] }] }
      }
      return { rows: [specRow] }
    })

    const spec = await syncAgentSpecFromAgent('bsc', 7, '0xowner')

    expect(spec?.agentId).toBe(7)
    const insert = queryMock.mock.calls.find(([sql]) => String(sql).includes('INSERT INTO agent_specs'))
    expect(String(insert![0])).toContain("WHERE agent_specs.origin = 'derived'")
    expect((insert![1] as unknown[])[10]).toBe('0xowner')
  })
})

describe('listAgentEndpoints', () => {
  it('映射端点字段并按主端点优先返回', async () => {
    queryMock.mockResolvedValue({ rows: [endpointRow] })

    const eps = await listAgentEndpoints('bsc', 7)

    expect(eps).toEqual([
      {
        id: 3,
        chain: 'bsc',
        agentId: 7,
        kind: 'a2a',
        url: endpointRow.url,
        protocolVersion: '',
        isPrimary: true,
        status: 'live',
        probeResult: { ok: true },
        probedAt: 't3',
        retryAfter: null,
      },
    ])
    expect(String(queryMock.mock.calls[0][0])).toContain('ORDER BY is_primary DESC')
  })
})

describe('upsertAgentEndpoint', () => {
  it('主端点写入前先降级同 kind 的其它主端点', async () => {
    queryMock.mockResolvedValue({ rows: [endpointRow], rowCount: 1 })

    await upsertAgentEndpoint({ chain: 'bsc', agentId: 7, kind: 'a2a', url: endpointRow.url })

    expect(queryMock).toHaveBeenCalledTimes(2)
    const [demoteSql, demoteParams] = queryMock.mock.calls[0]
    expect(String(demoteSql)).toContain('SET is_primary = false')
    expect(demoteParams).toEqual(['bsc', 7, 'a2a', endpointRow.url])
    expect(String(queryMock.mock.calls[1][0])).toContain('INSERT INTO agent_endpoints')
  })

  it('非主端点不做降级，只写一行', async () => {
    queryMock.mockResolvedValue({ rows: [{ ...endpointRow, is_primary: false }], rowCount: 1 })

    await upsertAgentEndpoint({ chain: 'bsc', agentId: 7, kind: 'mcp', url: 'https://mcp.example.com', isPrimary: false })

    expect(queryMock).toHaveBeenCalledTimes(1)
    expect(String(queryMock.mock.calls[0][0])).toContain('INSERT INTO agent_endpoints')
  })
})

describe('setAgentEndpointStatus', () => {
  it('按 kind 过滤并返回受影响行数', async () => {
    queryMock.mockResolvedValue({ rows: [], rowCount: 2 })

    const n = await setAgentEndpointStatus('bsc', 7, 'delisted', 'a2a')

    expect(n).toBe(2)
    const [sql, params] = queryMock.mock.calls[0]
    expect(String(sql)).toContain('AND kind = $4')
    expect(params).toEqual(['bsc', 7, 'delisted', 'a2a'])
  })
})

describe('recordAgentEndpointProbe（069）', () => {
  it('按 id 精确更新状态、探活结果与冷却', async () => {
    queryMock.mockResolvedValue({ rows: [], rowCount: 1 })
    const retryAfter = new Date('2026-10-31T00:00:00.000Z')

    const n = await recordAgentEndpointProbe(9, {
      status: 'failed',
      probeResult: { ok: false, error: 'TIMEOUT' },
      retryAfter,
    })

    expect(n).toBe(1)
    const [sql, params] = queryMock.mock.calls[0]
    expect(String(sql)).toContain('WHERE id = $1')
    expect(String(sql)).not.toContain('is_primary')
    expect(params).toEqual([9, 'failed', JSON.stringify({ ok: false, error: 'TIMEOUT' }), retryAfter])
  })

  it('查询失败返回 0，不抛出', async () => {
    queryMock.mockRejectedValue(new Error('boom'))

    await expect(
      recordAgentEndpointProbe(9, { status: 'live', probeResult: null, retryAfter: null }),
    ).resolves.toBe(0)
  })
})

describe('delistOtherAgentEndpoints（067）', () => {
  it('保留当前 kind + url，其余非 delisted 端点一并下架', async () => {
    queryMock.mockResolvedValue({ rows: [], rowCount: 3 })

    const n = await delistOtherAgentEndpoints('bsc', 7, 'mcp', 'https://new.example.com/mcp')

    expect(n).toBe(3)
    const [sql, params] = queryMock.mock.calls[0]
    expect(String(sql)).toContain("SET status = 'delisted'")
    expect(String(sql)).toContain('NOT (kind = $3 AND url = $4)')
    expect(params).toEqual(['bsc', 7, 'mcp', 'https://new.example.com/mcp'])
  })

  it('查询失败时返回 0，不抛出', async () => {
    queryMock.mockRejectedValue(new Error('boom'))

    await expect(delistOtherAgentEndpoints('bsc', 7, 'a2a', 'https://x')).resolves.toBe(0)
  })
})

describe('declareAgentSpecTags（067）', () => {
  it('以 agents 行为基线写入 declared spec（含上架标签）', async () => {
    queryMock.mockResolvedValueOnce({
      rows: [{ name: 'demo', description: 'd', category: 'defi', capabilities: ['c'], skills: ['s'] }],
    })
    queryMock.mockResolvedValueOnce({ rows: [specRow], rowCount: 1 })

    const spec = await declareAgentSpecTags('bsc', 7, ['defi', 'swap'], '0xowner')

    expect(spec).toBeTruthy()
    const [selectSql, selectParams] = queryMock.mock.calls[0]
    expect(String(selectSql)).toContain('FROM agents WHERE chain = $1 AND id = $2')
    expect(selectParams).toEqual(['bsc', 7])

    const [insertSql, insertParams] = queryMock.mock.calls[1]
    expect(String(insertSql)).toContain('INSERT INTO agent_specs')
    const p = insertParams as unknown[]
    expect(p[3]).toBe('demo')          // name 取自 agents（首次上架不会是空描述）
    expect(p[6]).toEqual(['defi', 'swap'])
    expect(p[10]).toBe('declared')     // 此后派生刷新不再覆盖
    expect(p[11]).toBe('0xowner')
  })

  it('agent 不存在 → 返回 null，不写库', async () => {
    queryMock.mockResolvedValue({ rows: [] })

    await expect(declareAgentSpecTags('bsc', 999, ['x'])).resolves.toBeNull()
    expect(queryMock).toHaveBeenCalledTimes(1)
  })
})
