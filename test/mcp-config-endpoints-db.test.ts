// ---------------------------------------------------------------------------
// MCP config / endpoint 工具：事实源是平台 DB（agent_specs / agent_endpoints）
// ---------------------------------------------------------------------------
// 链上 ConfigurationRegistry / MultiEndpointRegistry 自部署以来无写入
// （BSC getConfigCounter() == 0、getEndpointsByProtocol("mcp") == []），
// 这 6 个工具必须读 DB，否则永远返回空。
// ---------------------------------------------------------------------------
import { beforeEach, describe, expect, it, vi } from 'vitest'

const queryMock = vi.hoisted(() => vi.fn())

vi.mock('../src/lib/db', () => ({ getPool: () => ({ query: queryMock }) }))

import { executeToolCall } from '../src/domains/dev-ecosystem/services/mcp-executor'

const SPEC_ROW = {
  name: 'Research Agent',
  description: 'Does research',
  category: 'research',
  tags: ['ai', 'search'],
  capabilities: ['web'],
  skills: ['analysis'],
  card: { name: 'Research Agent' },
  spec_version: 3,
  origin: 'platform',
  updated_at: '2026-11-01T00:00:00.000Z',
}

const ENDPOINT_ROWS = [
  { id: 11, kind: 'mcp', url: 'https://a.example.com/mcp', protocol_version: '2025-06-18', is_primary: true, status: 'live' },
  { id: 12, kind: 'http', url: 'https://a.example.com/api', protocol_version: 'v1', is_primary: false, status: 'live' },
  { id: 13, kind: 'mcp', url: 'https://old.example.com/mcp', protocol_version: '2025-06-18', is_primary: false, status: 'draft' },
]

beforeEach(() => {
  vi.clearAllMocks()
})

describe('actora_config_get / _list / _set — 读 agent_specs', () => {
  it('config_get 按 chain + agentId 读 DB 并回显字段', async () => {
    queryMock.mockResolvedValueOnce({ rows: [SPEC_ROW] })

    const result = (await executeToolCall('actora_config_get', { agentId: 7, configKey: 'name' })) as any

    expect(queryMock).toHaveBeenCalledTimes(1)
    expect(queryMock.mock.calls[0][1]).toEqual(['bsc', 7])
    expect(result.configValue).toBe('Research Agent')
    expect(result.dataType).toBe('string')
    expect(result.isActive).toBe(true)
    expect(result.source).toBe('agent_specs')
  })

  it('config_get 未知 key → error + availableKeys', async () => {
    queryMock.mockResolvedValueOnce({ rows: [SPEC_ROW] })

    const result = (await executeToolCall('actora_config_get', { agentId: 7, configKey: 'nope' })) as any

    expect(result.error).toContain('unknown config key')
    expect(result.availableKeys).toContain('name')
    expect(result.availableKeys).toContain('card')
  })

  it('config_get 无 AgentSpec → error（不读链）', async () => {
    queryMock.mockResolvedValueOnce({ rows: [] })

    const result = (await executeToolCall('actora_config_get', { agentId: 7, configKey: 'name' })) as any

    expect(result.error).toContain('AgentSpec not found')
  })

  it('config_list 返回全部 7 个字段与版本信息', async () => {
    queryMock.mockResolvedValueOnce({ rows: [SPEC_ROW] })

    const result = (await executeToolCall('actora_config_list', { agentId: 7 })) as any

    expect(result.configs).toHaveLength(7)
    expect(result.configs.map((c: any) => c.configKey)).toContain('tags')
    expect(result.specVersion).toBe(3)
    expect(result.origin).toBe('platform')
    expect(result.source).toBe('agent_specs')
  })

  it('config_set 是写操作：返回平台 API 指引而非写链', async () => {
    const result = (await executeToolCall('actora_config_set', { agentId: 7, configKey: 'name', configValue: 'x' })) as any

    expect(result._writeOp).toBe(true)
    expect(result.method).toBe('PATCH')
    expect(result.endpoint).toBe('/api/v1/agents/bsc/7')
    expect(queryMock).not.toHaveBeenCalled()
  })
})

describe('actora_endpoint_* — 读 agent_endpoints', () => {
  it('endpoint_list 排除 delisted 并映射字段', async () => {
    queryMock.mockResolvedValueOnce({ rows: ENDPOINT_ROWS })

    const result = (await executeToolCall('actora_endpoint_list', { agentId: 7 })) as any

    const sql = String(queryMock.mock.calls[0][0])
    expect(sql).toContain('status <>')
    expect(sql).not.toContain(`status = 'live'`)
    expect(result.endpoints).toHaveLength(3)
    expect(result.endpoints[0]).toEqual({
      endpointId: 11,
      kind: 'mcp',
      url: 'https://a.example.com/mcp',
      protocolVersion: '2025-06-18',
      isPrimary: true,
      isActive: true,
      status: 'live',
    })
    expect(result.endpoints[2].isActive).toBe(false)
  })

  it('endpoint_active 只取 live', async () => {
    queryMock.mockResolvedValueOnce({ rows: ENDPOINT_ROWS.filter((r) => r.status === 'live') })

    const result = (await executeToolCall('actora_endpoint_active', { agentId: 7 })) as any

    expect(String(queryMock.mock.calls[0][0])).toContain(`AND status = 'live'`)
    expect(result.endpoints).toHaveLength(2)
    expect(result.source).toBe('agent_endpoints')
  })

  it('endpoint_best_mcp 取首个 live 的 MCP url', async () => {
    queryMock.mockResolvedValueOnce({ rows: ENDPOINT_ROWS.filter((r) => r.status === 'live') })

    const result = (await executeToolCall('actora_endpoint_best_mcp', { agentId: 7 })) as any

    expect(result.mcpUrl).toBe('https://a.example.com/mcp')
  })

  it('endpoint_best_mcp 无 MCP 端点 → null', async () => {
    queryMock.mockResolvedValueOnce({ rows: [ENDPOINT_ROWS[1]] })

    const result = (await executeToolCall('actora_endpoint_best_mcp', { agentId: 7 })) as any

    expect(result.mcpUrl).toBeNull()
  })
})
