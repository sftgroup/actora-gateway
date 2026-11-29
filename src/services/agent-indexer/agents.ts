// ---------------------------------------------------------------------------
// Actora Gateway — Agent Indexer / agents table sync
// ---------------------------------------------------------------------------
// Reads agent metadata from IdentityRegistry (ERC-721) and writes it through
// ./agent-store (the only agents-table write entrypoint).
// ---------------------------------------------------------------------------

import { ethers } from 'ethers'
import { parseTokenURIJSON } from '@actora/sdk'
import { getPool } from '../../lib/db'
import { config } from '../../config'
import { CHAINS, MARKET_CHAINS, type ChainKey } from '../chain-config'
import { syncAgentSpecFromAgent } from '../agent-spec'
import { upsertIndexedAgent } from '../../domains/identity-market/services/agent-store'
import { DEFAULT_CHAIN, chainProvider, detectFlavor, isIndexableAgent } from './chain'
import { IDENTITY_ABI } from './abi'
import { readAgentAttributes, extractMetadata, parseSkillsAttribute } from './attributes'
import { readAgentOwnerOnChain } from './owner'

/** Fetch one agent from chain and upsert it into the agents table. */
async function fetchAndUpsertAgent(agentId: number, contract: ethers.Contract, chain: ChainKey = DEFAULT_CHAIN): Promise<boolean> {
  const pool = getPool()
  const flavor = await detectFlavor(chain, contract)

  // owner：见 readAgentOwnerOnChain（legacy 的 getAgentOwner 是铸造快照，不能用于增量同步）。
  // On-chain attributes（metadataPairs written at registration）：legacy 读全量视图
  // `getAgentMetadata`；canonical 无该视图，按已知键逐个 `getMetadata`。
  // The Studio publish flow stores name/description/category here because its tokenURI
  // points to an encrypted IPFS payload (no readable JSON). Raw non-UTF-8 bytes
  // (e.g. a binary AES key) must not break indexing — decoded leniently.
  const [owner, tokenURI, attrs] = await Promise.all([
    readAgentOwnerOnChain(contract, agentId, flavor),
    contract.tokenURI(agentId).catch(() => null),
    readAgentAttributes(contract, agentId, flavor),
  ])
  if (!owner || !tokenURI) return false

  const parsed = parseTokenURIJSON(tokenURI)
  const parsedCategory = typeof parsed?.category === 'string' && parsed.category ? String(parsed.category) : ''
  const category = parsedCategory || attrs.category || 'other'

  // tokenURI JSON may be unreadable — Studio publishes an *encrypted* IPFS
  // payload behind an auth-gated gateway, so parseTokenURIJSON returns nothing.
  // The publish flow mirrors name/description/category/tags into the on-chain
  // attrs precisely to cover that case; merge them in as fallbacks so the
  // agents table (and derived prompts) always carry the real display data.
  const mergedParsed: Record<string, unknown> = { ...(parsed ?? {}) }
  for (const k of ['name', 'description', 'category', 'tags'] as const) {
    const v = attrs[k]
    if (v && !mergedParsed[k]) mergedParsed[k] = k === 'tags' ? v.split(',').filter(Boolean) : v
  }
  // On-chain skill *names* feed the display column (tokenURI JSON still wins if it has skills).
  const skillsAttr = parseSkillsAttribute(attrs.skills)
  if (skillsAttr?.kind === 'names' && !mergedParsed.skills) mergedParsed.skills = skillsAttr.names
  const { name, description, tags, capabilities, skills, isActive, agentCreatedAt } =
    extractMetadata(mergedParsed, agentId)

  // Runnable skill defs live in metadata_json.attributes.skills — the Conversation
  // Service's agentId mode reads metadata_json (top-level `skills`, then
  // `attributes.skills`) when building callable tools. The on-chain attribute is the
  // update path (setMetadata), so it overrides a def list embedded in the tokenURI JSON.
  const metadataJson: Record<string, unknown> = { ...(parsed ?? {}) }
  if (skillsAttr?.kind === 'defs') {
    const prev = metadataJson.attributes
    const prevAttrs = prev && typeof prev === 'object' && !Array.isArray(prev)
      ? (prev as Record<string, unknown>)
      : {}
    metadataJson.attributes = { ...prevAttrs, skills: skillsAttr.defs }
  }

  await upsertIndexedAgent({
    chain,
    agentId,
    owner,
    name,
    description,
    tags,
    capabilities,
    skills,
    category,
    isActive,
    agentCreatedAt,
    tokenURI,
    metadataJson,
  })

  // 064：链上元数据变化后刷新 AgentSpec 快照（origin='declared' 的不被覆盖）。
  await syncAgentSpecFromAgent(chain, agentId, owner)

  // 托管 payload 密钥回填：发布时作者把网关发放的 keyId 写进链上属性
  // `payload_key_id`，这里按该属性把托管密钥关联到真实 agentId。非致命：
  // 迁移未执行 / 属性非法都不应影响 agent 索引本身。失败不静默——记一条 warn
  // 便于对账（例如唯一约束冲突：该 Agent 已绑定过另一把密钥）。
  const payloadKeyId = attrs.payload_key_id
  if (payloadKeyId) {
    try {
      await pool.query(
        `UPDATE agent_payload_keys SET chain = $2, agent_id = $3
         WHERE key_id = $1 AND agent_id IS NULL`,
        [payloadKeyId, chain, agentId]
      )
    } catch (err) {
      console.warn(
        `[agent-indexer] payload key backfill failed (keyId=${payloadKeyId} chain=${chain} agentId=${agentId}):`,
        (err as Error).message
      )
    }
  }

  return true
}

// ── Full sync ───────────────────────────────────────────────────────────────

let fullSyncRunning = false

/** 对单链执行全量 agent 同步。 */
export async function syncAgentsForChain(chain: ChainKey = DEFAULT_CHAIN): Promise<{ synced: number; total: number }> {
  if (fullSyncRunning) return { synced: 0, total: 0 }  // re-entrancy guard (timer + manual trigger)

  const provider = chainProvider(chain)
  const contract = new ethers.Contract(CHAINS[chain].identityRegistry, IDENTITY_ABI, provider)

  const flavor = await detectFlavor(chain, contract)

  // 枚举候选 agentId：
  //   - legacy  ：`totalAgents()` 计数器 + 1-based 连续 ID 区间
  //   - standard：无计数器视图 → 由 `Transfer` 日志派生（0-based，含历史销毁的 token）
  let ids: number[]
  if (flavor === 'legacy') {
    const total = Number(await contract.totalAgents().catch(() => 0))
    if (total <= 0) return { synced: 0, total: 0 }
    ids = []
    for (let i = 1; i <= total; i++) ids.push(i)
  } else {
    // canonical 是共享单例（BSC 38 万+ agent），日志派生会拖垮 RPC —— 只同步白名单。
    const whitelist = CHAINS[chain].agentWhitelist
    if (whitelist.length === 0) {
      console.error(
        `[agent-indexer] ${chain} identity 已切 canonical 但未配置 CANONICAL_AGENT_WHITELIST —— 拒绝全量扫描`
      )
      return { synced: 0, total: 0 }
    }
    ids = [...whitelist].sort((a, b) => a - b)
  }

  if (ids.length === 0) return { synced: 0, total: 0 }

  fullSyncRunning = true
  const batchSize = config.agentsIndexBatchSize
  const total = ids.length
  let synced = 0

  try {
    for (let start = 0; start < ids.length; start += batchSize) {
      const batchIds = ids.slice(start, start + batchSize)

      const results = await Promise.allSettled(
        batchIds.map((id) => fetchAndUpsertAgent(id, contract, chain))
      )
      synced += results.filter(r => r.status === 'fulfilled' && r.value).length
    }
  } finally {
    fullSyncRunning = false
  }

  return { synced, total }
}

/** 全量同步所有市场链（内部测试链 + bsc）。 */
export async function syncAgents(): Promise<{ synced: number; total: number }> {
  let synced = 0
  let total = 0
  for (const chain of MARKET_CHAINS) {
    const r = await syncAgentsForChain(chain).catch(() => ({ synced: 0, total: 0 }))
    synced += r.synced
    total += r.total
  }
  return { synced, total }
}

// ── Incremental sync (event-driven) ─────────────────────────────────────────

/** Sync a single agent (mint/transfer event). Returns true when upserted. */
export async function syncAgentId(agentId: number, chain: ChainKey = DEFAULT_CHAIN): Promise<boolean> {
  if (!isIndexableAgent(chain, agentId)) return false
  const provider = chainProvider(chain)
  const contract = new ethers.Contract(CHAINS[chain].identityRegistry, IDENTITY_ABI, provider)
  return fetchAndUpsertAgent(agentId, contract, chain)
}

/**
 * 认领后强制索引单个 agent —— 跳过 `CANONICAL_AGENT_WHITELIST`。
 *
 * 白名单只用于限制「全量扫描 / Transfer 日志订阅」的候选集（canonical 是跨项目
 * 共享单例，BSC 38 万+ token）。认领流程已通过 `ownerOf` 校验所有权，这里按
 * 精确 id 读一条链上记录，成本固定，因此不必等运维把 id 写进白名单并重启。
 * 返回 false 表示链上不存在 / RPC 读取失败，调用方不应把认领判为失败。
 */
export async function syncClaimedAgent(agentId: number, chain: ChainKey = DEFAULT_CHAIN): Promise<boolean> {
  const provider = chainProvider(chain)
  const contract = new ethers.Contract(CHAINS[chain].identityRegistry, IDENTITY_ABI, provider)
  return fetchAndUpsertAgent(agentId, contract, chain)
}

/** 移除被销毁的 agent（Transfer → 0x0 burn 事件）。 */
export async function removeAgent(agentId: number, chain: ChainKey = DEFAULT_CHAIN): Promise<void> {
  const pool = getPool()
  await pool.query('DELETE FROM agents WHERE chain = $1 AND id = $2', [chain, agentId])
}
