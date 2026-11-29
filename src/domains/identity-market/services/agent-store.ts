// ---------------------------------------------------------------------------
// Actora Gateway — agents 表唯一写入入口
// ---------------------------------------------------------------------------
// 所有权：Agent 身份与市场组（G2）。
// 约束：路由 / 索引器 / 后台任务不得直接 INSERT/UPDATE agents，必须调用本模块。
// 读查询仍可留在各业务 service；本模块只收敛写入语义（含 owner 对账）。
// ---------------------------------------------------------------------------

import { getPool } from '../../../lib/db'

export interface SandboxAgentInput {
  owner: string
  name: string
  description: string
  tags: string[]
  capabilities: string[]
  skills: unknown[]
  category: string
  sandboxState: Record<string, unknown>
}

export interface CentralAgentInput {
  owner: string
  name: string
  description: string
  tags: string[]
  capabilities: string[]
  skills: unknown[]
  category: string
}

export interface CentralAgentPatch {
  name?: string
  description?: string
  tags?: string[]
  capabilities?: string[]
  skills?: unknown[]
  category?: string
  isActive?: boolean
}

export interface PlatformLlmPatch {
  enabled?: boolean
  model?: string | null
  dailyLimit?: number
}

export interface IndexedAgentInput {
  chain: string
  agentId: number
  owner: string
  name: string
  description: string
  tags: unknown
  capabilities: unknown
  skills: unknown
  category: string
  isActive: boolean
  agentCreatedAt: unknown
  tokenURI: string
  metadataJson: Record<string, unknown>
}

export async function insertSandboxAgent(input: SandboxAgentInput): Promise<any> {
  const { rows } = await getPool().query(
    `INSERT INTO agents
       (chain, id, owner, name, description, tags, capabilities, skills, category,
        is_active, source, agent_created_at, sandbox_state)
     VALUES ('sandbox', -NEXTVAL('agents_id_seq'), $1, $2, $3, $4, $5, $6, $7,
             true, 'sandbox', EXTRACT(EPOCH FROM NOW())::bigint, $8::jsonb)
     RETURNING id, name, description, category, created_at`,
    [
      input.owner,
      input.name,
      input.description,
      input.tags,
      input.capabilities,
      input.skills,
      input.category,
      JSON.stringify(input.sandboxState),
    ]
  )
  return rows[0]
}

/** 合并 sandbox_state（probe / 收款地址 / 价格等），不覆盖其他键。 */
export async function mergeSandboxAgentState(
  agentId: number,
  patch: Record<string, unknown>
): Promise<void> {
  await getPool().query(
    `UPDATE agents
        SET sandbox_state = COALESCE(sandbox_state, '{}'::jsonb) || $2::jsonb,
            updated_at = NOW()
      WHERE chain = 'sandbox' AND id = $1`,
    [agentId, JSON.stringify(patch)]
  )
}

export async function markSandboxAgentPublished(
  agentId: number,
  targetAgentId: number
): Promise<void> {
  await getPool().query(
    `UPDATE agents
        SET superseded_by = $2, is_active = false, updated_at = NOW()
      WHERE chain = 'sandbox' AND id = $1`,
    [agentId, targetAgentId]
  )
}

export async function insertCentralAgent(input: CentralAgentInput): Promise<any> {
  const { rows } = await getPool().query(
    `INSERT INTO agents (chain, id, owner, name, description, tags, capabilities, skills, category, is_active, source, agent_created_at, created_at, updated_at)
       VALUES ('central', -NEXTVAL('agents_id_seq'), $1, $2, $3, $4, $5, $6, $7, true, 'central',
               EXTRACT(EPOCH FROM NOW())::bigint, NOW(), NOW())
       RETURNING id, owner, name, description, tags, capabilities, skills, category, is_active, source, created_at`,
    [input.owner, input.name, input.description, input.tags, input.capabilities, input.skills, input.category]
  )
  return rows[0]
}

export async function updateCentralAgent(
  agentId: number,
  patch: CentralAgentPatch
): Promise<any> {
  const set: string[] = []
  const params: unknown[] = [agentId]
  const add = (col: string, value: unknown) => {
    params.push(value)
    set.push(`${col} = $${params.length}`)
  }
  if (patch.name !== undefined) add('name', patch.name)
  if (patch.description !== undefined) add('description', patch.description)
  if (patch.tags !== undefined) add('tags', patch.tags)
  if (patch.capabilities !== undefined) add('capabilities', patch.capabilities)
  if (patch.skills !== undefined) add('skills', patch.skills)
  if (patch.category !== undefined) add('category', patch.category)
  if (patch.isActive !== undefined) add('is_active', patch.isActive)
  set.push('updated_at = NOW()')

  const { rows } = await getPool().query(
    `UPDATE agents
       SET ${set.join(', ')}
       WHERE id = $1
       RETURNING id, owner, name, description, tags, capabilities, skills, category, is_active, source, created_at`,
    params
  )
  return rows[0]
}

export async function deactivateCentralAgent(agentId: number): Promise<void> {
  await getPool().query(
    `UPDATE agents SET is_active = false, updated_at = NOW() WHERE id = $1`,
    [agentId]
  )
}

export async function setAgentPayoutAddress(
  chain: string,
  agentId: number,
  payoutAddress: string | null
): Promise<Array<{ chain: string; id: number; payout_address: string | null }>> {
  const { rows } = await getPool().query(
    `UPDATE agents SET payout_address = $3, updated_at = NOW()
      WHERE chain = $1 AND id = $2
      RETURNING chain, id, payout_address`,
    [chain, agentId, payoutAddress]
  )
  return rows
}

export async function updateAgentPlatformLlm(
  chain: string,
  agentId: number,
  patch: PlatformLlmPatch
): Promise<any> {
  const set: string[] = []
  const values: unknown[] = []
  if (patch.enabled !== undefined) {
    values.push(patch.enabled)
    set.push(`use_platform_llm = $${values.length}`)
  }
  if (patch.model !== undefined) {
    values.push(patch.model)
    set.push(`platform_llm_model = $${values.length}`)
  }
  if (patch.dailyLimit !== undefined) {
    values.push(patch.dailyLimit)
    set.push(`platform_llm_daily_limit = $${values.length}`)
  }
  values.push(chain, agentId)
  const { rows } = await getPool().query(
    `UPDATE agents SET ${set.join(', ')}, updated_at = NOW()
      WHERE chain = $${values.length - 1} AND id = $${values.length}
      RETURNING chain, id, use_platform_llm, platform_llm_model, platform_llm_daily_limit`,
    values
  )
  return rows[0]
}

/** 链上索引器 upsert（唯一链上写入路径）。 */
export async function upsertIndexedAgent(input: IndexedAgentInput): Promise<void> {
  await getPool().query(
    `INSERT INTO agents (chain, id, owner, name, description, tags, capabilities, skills, category, is_active, agent_created_at, token_uri, metadata_json, payout_address, synced_at, updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,NOW(),NOW())
     ON CONFLICT (chain, id) DO UPDATE SET
       owner = EXCLUDED.owner,
       name = EXCLUDED.name,
       description = EXCLUDED.description,
       tags = EXCLUDED.tags,
       capabilities = EXCLUDED.capabilities,
       skills = EXCLUDED.skills,
       category = EXCLUDED.category,
       is_active = EXCLUDED.is_active,
       agent_created_at = EXCLUDED.agent_created_at,
       token_uri = EXCLUDED.token_uri,
       metadata_json = EXCLUDED.metadata_json,
       -- 收款地址：未配置时初始化为 owner；仅当它仍是旧 owner（即默认值、无人自定义）时
       -- 跟随所有权转移，开发者自己配置的多签 / 公司地址不被覆盖。
       payout_address = CASE
         WHEN agents.payout_address IS NULL THEN EXCLUDED.payout_address
         WHEN LOWER(agents.payout_address) = LOWER(agents.owner) THEN EXCLUDED.payout_address
         ELSE agents.payout_address
       END,
       synced_at = NOW(),
       updated_at = NOW()`,
    [
      input.chain, input.agentId, input.owner, input.name, input.description, input.tags,
      input.capabilities, input.skills, input.category, input.isActive, input.agentCreatedAt,
      input.tokenURI, JSON.stringify(input.metadataJson),
      // payout_address 单独占一个参数：owner 列是 varchar(42)、payout_address 是 text，
      // 两者复用同一个 $3 会让 PostgreSQL 报 inconsistent types deduced for parameter。
      input.owner,
    ]
  )
}

/** owner 对账：payout 仍等于旧 owner 时同步跟随，否则保留开发者自定义地址。 */
export async function updateIndexedAgentOwner(
  chain: string,
  agentId: number,
  previousOwner: string | null,
  newOwner: string
): Promise<number> {
  const res = await getPool().query(
    `UPDATE agents SET owner = $3,
       payout_address = CASE
         WHEN payout_address IS NULL OR LOWER(payout_address) = LOWER($2) THEN $3
         ELSE payout_address
       END,
       synced_at = NOW(), updated_at = NOW()
     WHERE chain = $1 AND id = $4`,
    [chain, previousOwner, newOwner, agentId]
  )
  return res.rowCount ?? 0
}
