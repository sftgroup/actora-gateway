// ---------------------------------------------------------------------------
// Actora Gateway — AgentSpec 单一描述源 + 端点读写（迁移 064）
// ---------------------------------------------------------------------------
// 两条供给轨共用同一套描述/端点：
//   A 轨（第三方开发者） agents + agent_listings → agent_specs / agent_endpoints
//   B 轨（自营 central）  agents（负 ID）        → agent_specs / agent_endpoints
//
// 语义：
//   - `origin='derived'`：由 agents 字段派生（索引器 / 上架 / 中心化注册触发）；
//     派生刷新只在 origin='derived' 时生效，绝不覆盖开发者显式声明的内容。
//   - `origin='declared'`：开发者显式声明（控制台写入），以一抵多发布时以此为准。
//   - `card` 是 A2A AgentCard 形状的对外文档快照；新增字段直接进 card，无需改表。
// ---------------------------------------------------------------------------

import { getPool } from '../lib/db'
import { log } from './chain-data-reader'

export type SpecOrigin = 'derived' | 'declared'
export type EndpointKind = 'a2a' | 'mcp' | 'openapi' | 'x402'
export type EndpointStatus = 'pending' | 'live' | 'failed' | 'delisted'

export interface AgentSpec {
  chain: string
  agentId: number
  specVersion: string
  name: string
  description: string
  category: string
  tags: string[]
  capabilities: string[]
  skills: string[]
  card: Record<string, unknown>
  origin: SpecOrigin
  updatedBy: string
  createdAt: string
  updatedAt: string
}

export interface AgentSpecInput {
  chain: string
  agentId: number
  name: string
  description?: string
  category?: string
  tags?: string[]
  capabilities?: string[]
  skills?: string[]
  specVersion?: string
  card?: Record<string, unknown>
  updatedBy?: string
  /** 'derived'（默认）| 'declared' */
  origin?: SpecOrigin
}

export interface AgentEndpoint {
  id: number
  chain: string
  agentId: number
  kind: EndpointKind
  url: string
  protocolVersion: string
  isPrimary: boolean
  status: EndpointStatus
  probeResult: unknown | null
  probedAt: string | null
  retryAfter: string | null
}

export interface AgentEndpointInput {
  chain: string
  agentId: number
  kind: EndpointKind
  url: string
  protocolVersion?: string
  isPrimary?: boolean
  status?: EndpointStatus
  probeResult?: unknown
  probedAt?: Date | null
  retryAfter?: Date | null
}

const SPEC_COLUMNS = `chain, agent_id, spec_version, name, description, category, tags,
  capabilities, skills, card, origin, updated_by, created_at, updated_at`

const ENDPOINT_COLUMNS = `id, chain, agent_id, kind, url, protocol_version, is_primary,
  status, probe_result, probed_at, retry_after`

function mapSpec(row: Record<string, any>): AgentSpec {
  return {
    chain: row.chain,
    agentId: Number(row.agent_id),
    specVersion: row.spec_version,
    name: row.name ?? '',
    description: row.description ?? '',
    category: row.category ?? 'other',
    tags: row.tags ?? [],
    capabilities: row.capabilities ?? [],
    skills: row.skills ?? [],
    card: (row.card ?? {}) as Record<string, unknown>,
    origin: row.origin as SpecOrigin,
    updatedBy: row.updated_by ?? '',
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

function mapEndpoint(row: Record<string, any>): AgentEndpoint {
  return {
    id: Number(row.id),
    chain: row.chain,
    agentId: Number(row.agent_id),
    kind: row.kind as EndpointKind,
    url: row.url,
    protocolVersion: row.protocol_version ?? '',
    isPrimary: Boolean(row.is_primary),
    status: row.status as EndpointStatus,
    probeResult: row.probe_result ?? null,
    probedAt: row.probed_at ?? null,
    retryAfter: row.retry_after ?? null,
  }
}

/** 由结构化字段生成 A2A AgentCard 形状的文档（对外发布的最小集）。 */
export function buildAgentCard(input: {
  name: string
  description?: string
  specVersion?: string
  skills?: string[]
  capabilities?: string[]
  card?: Record<string, unknown>
}): Record<string, unknown> {
  return {
    name: input.name,
    description: input.description ?? '',
    version: input.specVersion ?? '1.0',
    skills: input.skills ?? [],
    capabilities: input.capabilities ?? [],
    defaultInputModes: ['text/plain'],
    defaultOutputModes: ['text/plain'],
    ...(input.card ?? {}),
  }
}

export async function getAgentSpec(chain: string, agentId: number): Promise<AgentSpec | null> {
  try {
    const { rows } = await getPool().query(
      `SELECT ${SPEC_COLUMNS} FROM agent_specs WHERE chain = $1 AND agent_id = $2 LIMIT 1`,
      [chain, agentId],
    )
    return rows[0] ? mapSpec(rows[0]) : null
  } catch (err) {
    log.warn(`getAgentSpec failed (agent=${agentId} chain=${chain}): ${(err as Error).message}`)
    return null
  }
}

/** 显式声明 / 覆盖 spec（origin 归一为 'declared'）。 */
export async function upsertAgentSpec(input: AgentSpecInput): Promise<AgentSpec> {
  const card = buildAgentCard(input)
  const { rows } = await getPool().query(
    `INSERT INTO agent_specs
       (chain, agent_id, spec_version, name, description, category, tags,
        capabilities, skills, card, origin, updated_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11, $12)
     ON CONFLICT (chain, agent_id) DO UPDATE
       SET spec_version = EXCLUDED.spec_version,
           name = EXCLUDED.name,
           description = EXCLUDED.description,
           category = EXCLUDED.category,
           tags = EXCLUDED.tags,
           capabilities = EXCLUDED.capabilities,
           skills = EXCLUDED.skills,
           card = EXCLUDED.card,
           origin = EXCLUDED.origin,
           updated_by = EXCLUDED.updated_by,
           updated_at = NOW()
     RETURNING ${SPEC_COLUMNS}`,
    [
      input.chain,
      input.agentId,
      input.specVersion ?? '1.0',
      input.name,
      input.description ?? '',
      input.category ?? 'other',
      input.tags ?? [],
      input.capabilities ?? [],
      input.skills ?? [],
      JSON.stringify(card),
      input.origin ?? 'declared',
      input.updatedBy ?? '',
    ],
  )
  return mapSpec(rows[0])
}

/**
 * 从 `agents` 行派生刷新 spec（索引器 / 中心化注册 / 上架后调用）。
 * origin='declared' 的行保持不动；返回 null 表示无需更新或 agent 不存在。
 */
export async function syncAgentSpecFromAgent(
  chain: string,
  agentId: number,
  updatedBy = '',
): Promise<AgentSpec | null> {
  try {
    const { rows: agentRows } = await getPool().query(
      `SELECT name, description, category, tags, capabilities, skills
         FROM agents WHERE chain = $1 AND id = $2 LIMIT 1`,
      [chain, agentId],
    )
    const agent = agentRows[0]
    if (!agent) return null

    const specVersion = '1.0'
    const card = buildAgentCard({
      name: agent.name ?? '',
      description: agent.description ?? '',
      specVersion,
      skills: agent.skills ?? [],
      capabilities: agent.capabilities ?? [],
    })

    const { rows } = await getPool().query(
      `INSERT INTO agent_specs
         (chain, agent_id, spec_version, name, description, category, tags,
          capabilities, skills, card, origin, updated_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, 'derived', $11)
       ON CONFLICT (chain, agent_id) DO UPDATE
         SET name = EXCLUDED.name,
             description = EXCLUDED.description,
             category = EXCLUDED.category,
             tags = EXCLUDED.tags,
             capabilities = EXCLUDED.capabilities,
             skills = EXCLUDED.skills,
             card = EXCLUDED.card,
             updated_at = NOW()
         WHERE agent_specs.origin = 'derived'
       RETURNING ${SPEC_COLUMNS}`,
      [
        chain,
        agentId,
        specVersion,
        agent.name ?? '',
        agent.description ?? '',
        agent.category || 'other',
        agent.tags ?? [],
        agent.capabilities ?? [],
        agent.skills ?? [],
        JSON.stringify(card),
        updatedBy,
      ],
    )
    return rows[0] ? mapSpec(rows[0]) : null
  } catch (err) {
    log.warn(`syncAgentSpecFromAgent failed (agent=${agentId} chain=${chain}): ${(err as Error).message}`)
    return null
  }
}

export async function listAgentEndpoints(chain: string, agentId: number): Promise<AgentEndpoint[]> {
  try {
    const { rows } = await getPool().query(
      `SELECT ${ENDPOINT_COLUMNS} FROM agent_endpoints
        WHERE chain = $1 AND agent_id = $2
        ORDER BY is_primary DESC, kind ASC, id ASC`,
      [chain, agentId],
    )
    return rows.map(mapEndpoint)
  } catch (err) {
    log.warn(`listAgentEndpoints failed (agent=${agentId} chain=${chain}): ${(err as Error).message}`)
    return []
  }
}

/**
 * 写入 / 更新端点。`isPrimary=true` 时先把同 kind 的其它主端点降级，
 * 否则会撞 `uq_agent_endpoints_primary` 唯一索引。
 */
export async function upsertAgentEndpoint(input: AgentEndpointInput): Promise<AgentEndpoint> {
  const pool = getPool()
  const isPrimary = input.isPrimary ?? true
  if (isPrimary) {
    await pool.query(
      `UPDATE agent_endpoints SET is_primary = false, updated_at = NOW()
        WHERE chain = $1 AND agent_id = $2 AND kind = $3 AND is_primary AND url <> $4`,
      [input.chain, input.agentId, input.kind, input.url],
    )
  }

  const { rows } = await pool.query(
    `INSERT INTO agent_endpoints
       (chain, agent_id, kind, url, protocol_version, is_primary, status,
        probe_result, probed_at, retry_after)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10)
     ON CONFLICT (chain, agent_id, kind, url) DO UPDATE
       SET protocol_version = EXCLUDED.protocol_version,
           is_primary = EXCLUDED.is_primary,
           status = EXCLUDED.status,
           probe_result = COALESCE(EXCLUDED.probe_result, agent_endpoints.probe_result),
           probed_at = COALESCE(EXCLUDED.probed_at, agent_endpoints.probed_at),
           retry_after = EXCLUDED.retry_after,
           updated_at = NOW()
     RETURNING ${ENDPOINT_COLUMNS}`,
    [
      input.chain,
      input.agentId,
      input.kind,
      input.url,
      input.protocolVersion ?? '',
      isPrimary,
      input.status ?? 'pending',
      input.probeResult === undefined ? null : JSON.stringify(input.probeResult),
      input.probedAt ?? null,
      input.retryAfter ?? null,
    ],
  )
  return mapEndpoint(rows[0])
}

/** 批量改状态（下架 = delisted；探活 = live / failed）。返回受影响行数。 */
export async function setAgentEndpointStatus(
  chain: string,
  agentId: number,
  status: EndpointStatus,
  kind?: EndpointKind,
): Promise<number> {
  const params: unknown[] = [chain, agentId, status]
  let sql = `UPDATE agent_endpoints SET status = $3, updated_at = NOW()
              WHERE chain = $1 AND agent_id = $2`
  if (kind) {
    params.push(kind)
    sql += ` AND kind = $4`
  }
  const { rowCount } = await getPool().query(sql, params)
  return rowCount ?? 0
}

/**
 * 后台探活结果回写（迁移 069）：成功回 live 并清空冷却，失败置 failed + 24h 冷却。
 * 只按 id 精确更新，不动 is_primary，也不触发同 kind 主端点降级。
 */
export async function recordAgentEndpointProbe(
  id: number,
  probe: { status: EndpointStatus; probeResult: unknown; retryAfter: Date | null },
): Promise<number> {
  try {
    const { rowCount } = await getPool().query(
      `UPDATE agent_endpoints
          SET status = $2, probe_result = $3, probed_at = NOW(), retry_after = $4, updated_at = NOW()
        WHERE id = $1`,
      [id, probe.status, JSON.stringify(probe.probeResult), probe.retryAfter],
    )
    return rowCount ?? 0
  } catch (err) {
    log.warn(`recordAgentEndpointProbe failed (id=${id}): ${(err as Error).message}`)
    return 0
  }
}

/**
 * 一个 listing 只对应一个协议端点：重新上架（换协议或换 URL）后，
 * 其余端点一律置 delisted，避免护照页继续显示旧地址。
 */
export async function delistOtherAgentEndpoints(
  chain: string,
  agentId: number,
  keepKind: EndpointKind,
  keepUrl: string,
): Promise<number> {
  try {
    const { rowCount } = await getPool().query(
      `UPDATE agent_endpoints SET status = 'delisted', updated_at = NOW()
        WHERE chain = $1 AND agent_id = $2 AND status <> 'delisted'
          AND NOT (kind = $3 AND url = $4)`,
      [chain, agentId, keepKind, keepUrl],
    )
    return rowCount ?? 0
  } catch (err) {
    log.warn(`delistOtherAgentEndpoints failed (agent=${agentId} chain=${chain}): ${(err as Error).message}`)
    return 0
  }
}

/**
 * 上架时把标签落为开发者声明（origin='declared'）。
 * 以 `agents` 行为基线补齐描述字段，避免首次上架写出空描述；
 * 一旦转为 declared，索引器的派生刷新不再覆盖整行（包括 tags）。
 */
export async function declareAgentSpecTags(
  chain: string,
  agentId: number,
  tags: string[],
  updatedBy = '',
): Promise<AgentSpec | null> {
  try {
    const { rows } = await getPool().query(
      `SELECT name, description, category, capabilities, skills
         FROM agents WHERE chain = $1 AND id = $2 LIMIT 1`,
      [chain, agentId],
    )
    const agent = rows[0]
    if (!agent) return null

    return await upsertAgentSpec({
      chain,
      agentId,
      name: agent.name ?? '',
      description: agent.description ?? '',
      category: agent.category || 'other',
      tags,
      capabilities: agent.capabilities ?? [],
      skills: agent.skills ?? [],
      origin: 'declared',
      updatedBy,
    })
  } catch (err) {
    log.warn(`declareAgentSpecTags failed (agent=${agentId} chain=${chain}): ${(err as Error).message}`)
    return null
  }
}
