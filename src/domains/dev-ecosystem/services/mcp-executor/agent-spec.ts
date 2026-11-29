// ---------------------------------------------------------------------------
// Actora Gateway — MCP executor agent spec / endpoint readers
// ---------------------------------------------------------------------------

import { getPool } from '../../../../lib/db'
import type { ChainKey } from '../../../../services/chain-config'

/**
 * 「配置」的权威事实源是平台 DB 的 AgentSpec，不是链上 ConfigurationRegistry：
 * 平台已把上架描述收敛到 `agent_specs`（迁移 064），链上注册表自部署以来
 * 无人写入（BSC `getConfigCounter() == 0`），继续读链只会返回空。
 */
export const SPEC_CONFIG_FIELDS = [
  { key: 'name', dataType: 'string', description: 'Display name' },
  { key: 'description', dataType: 'string', description: 'Public description' },
  { key: 'category', dataType: 'string', description: 'Marketplace category' },
  { key: 'tags', dataType: 'json', description: 'Discovery tags' },
  { key: 'capabilities', dataType: 'json', description: 'Declared capabilities' },
  { key: 'skills', dataType: 'json', description: 'Declared skills' },
  { key: 'card', dataType: 'json', description: 'Full A2A AgentCard snapshot' },
] as const

export async function readAgentSpecRow(ck: ChainKey, agentId: number): Promise<Record<string, unknown> | null> {
  const { rows } = await getPool().query(
    `SELECT name, description, category, tags, capabilities, skills, card, spec_version, origin, updated_at
       FROM agent_specs WHERE chain = $1 AND agent_id = $2`,
    [ck, agentId],
  )
  return rows[0] ?? null
}

export async function readAgentEndpointRows(ck: ChainKey, agentId: number, liveOnly: boolean) {
  const { rows } = await getPool().query(
    `SELECT id, kind, url, protocol_version, is_primary, status
       FROM agent_endpoints
      WHERE chain = $1 AND agent_id = $2 AND status <> 'delisted'
        ${liveOnly ? `AND status = 'live'` : ''}
      ORDER BY is_primary DESC, id`,
    [ck, agentId],
  )
  return rows.map((r) => ({
    endpointId: Number(r.id),
    kind: r.kind,
    url: r.url,
    protocolVersion: r.protocol_version,
    isPrimary: Boolean(r.is_primary),
    isActive: r.status === 'live',
    status: r.status,
  }))
}
