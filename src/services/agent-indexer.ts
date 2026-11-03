// ---------------------------------------------------------------------------
// Actora Gateway — Agent Indexer (reads chain → stores in PostgreSQL)
// ---------------------------------------------------------------------------
// Syncs agent metadata from IdentityRegistry (ERC-721) into the agents table.
// Handles: IPFS CIDs, base64 data URIs, and malformed tokenURIs.
// Also exposes syncAgentId() for event-driven incremental sync.
// ---------------------------------------------------------------------------

import { ethers } from 'ethers'
import { parseTokenURIJSON } from '@actora/sdk'
import { getPool } from '../lib/db'
import { config } from '../config'
import { ZERO_ADDRESS } from '../lib/constants'
import { CHAINS, MARKET_CHAINS, getProvider, isCanonicalIdentity, type ChainKey } from './chain-config'
import { isPrimaryInstance } from '../lib/instance'
import { syncAgentSpecFromAgent } from './agent-spec'

/** 默认链（未显式指定时同步的对外市场默认链）。 */
const DEFAULT_CHAIN: ChainKey = 'bsc'

/** 链是否已开通（IdentityRegistry + SubscriptionManager 均已配置真实地址）。 */
function chainConfigured(chain: ChainKey): boolean {
  return CHAINS[chain].identityRegistry !== ZERO_ADDRESS && CHAINS[chain].subscriptionManager !== ZERO_ADDRESS
}

/**
 * 该 agentId 是否允许进入索引：legacy 链全收；canonical 共享单例只收白名单，
 * 避免 watcher 把外部项目铸造的 agent 写进我们的 agents 表。
 */
function isIndexableAgent(chain: ChainKey, agentId: number): boolean {
  if (!isCanonicalIdentity(chain)) return true
  return CHAINS[chain].agentWhitelist.includes(agentId)
}

/** 按链选择 RPC provider（进程内单例，带 Keel 鉴权头；勿每次 new，会泄漏重试循环）。 */
function chainProvider(chain: ChainKey): ethers.JsonRpcProvider {
  return getProvider(chain)
}

/**
 * 注册表实现风格（缓存）：
 *   - `legacy`  ：历史一代 / 早期 draft（有 `totalAgents` / `getAgentMetadata` 全量视图）
 *   - `standard`：canonical ERC-8004（无全量视图，owner 走 `ownerOf`，属性逐个 `getMetadata`，
 *                 ID 由 `Transfer` 日志派生，且为 0-based）
 * 探测方式：试读 `totalAgents()` —— 成功→legacy、revert→standard。结果按链缓存。
 */
type RegistryFlavor = 'legacy' | 'standard'
const flavorCache = new Map<string, RegistryFlavor>()

/**
 * 判断错误是否为「合约 revert」（函数不存在 / 调用被拒绝），而非网络 / 传输错误。
 *
 * flavor 探测**只在确定 revert 时**才判定为 canonical：否则一次 RPC 限流 / 超时会把
 * legacy 链（BSC/ETH/Base）误判为 standard → 改用 `Registered` 日志派生（legacy 无该
 * 事件）→ 读到 0 个 agent 且被永久缓存，直到重启。传输类错误应上抛重试。
 */
function isRevertError(err: unknown): boolean {
  let cur: unknown = err
  for (let i = 0; i < 6 && cur; i++) {
    const e = cur as { name?: string; message?: string; cause?: unknown }
    if (typeof e.name === 'string' && /revert/i.test(e.name)) return true
    if (typeof e.message === 'string' && /revert/i.test(e.message)) return true
    cur = e.cause
  }
  return false
}

async function detectFlavor(chain: ChainKey, contract: ethers.Contract): Promise<RegistryFlavor> {
  const cacheKey = `${chain}:${CHAINS[chain].identityRegistry.toLowerCase()}`
  const cached = flavorCache.get(cacheKey)
  if (cached) return cached

  let flavor: RegistryFlavor
  try {
    await contract.totalAgents()
    flavor = 'legacy'
  } catch (err) {
    if (!isRevertError(err)) throw err  // 传输错误：不缓存、上抛重试
    flavor = 'standard'
  }
  flavorCache.set(cacheKey, flavor)
  return flavor
}

/** canonical 标准注册表没有全量属性视图，只能按这些已知键逐个 `getMetadata`（索引消费的子集）。 */
const INDEXED_ATTRIBUTE_KEYS = ['name', 'description', 'category', 'tags', 'skills', 'payload_key_id'] as const

/** `bytes` 属性 → 明文：canonical 写入侧 hex 编码 UTF-8；非法字节（如二进制密钥）回退原始 hex。 */
function decodeAttrValue(v: string): string {
  if (!v.startsWith('0x')) return v
  try {
    const utf8 = Buffer.from(v.slice(2), 'hex').toString('utf8')
    // Buffer decodes invalid sequences to U+FFFD instead of throwing.
    return utf8.includes('\uFFFD') ? v : utf8
  } catch {
    return v
  }
}

/** 读取某 agent 的全部链上属性（legacy 全量视图 / canonical 逐键），失败返回空对象。 */
async function readAgentAttributes(
  contract: ethers.Contract,
  agentId: number,
  flavor: RegistryFlavor
): Promise<Record<string, string>> {
  const attrs: Record<string, string> = {}

  if (flavor === 'legacy') {
    const attrsRaw = (await contract.getAgentMetadata(agentId).catch(() => null)) as [string, string][] | null
    for (const entry of attrsRaw ?? []) {
      if (Array.isArray(entry) && entry.length >= 2) attrs[entry[0]] = decodeAttrValue(entry[1])
    }
    return attrs
  }

  await Promise.all(
    INDEXED_ATTRIBUTE_KEYS.map(async (key) => {
      const raw = (await contract.getMetadata(agentId, key).catch(() => null)) as string | null
      if (raw && raw !== '0x') attrs[key] = decodeAttrValue(raw)
    })
  )
  return attrs
}

const IDENTITY_ABI = [
  'function tokenURI(uint256 tokenId) view returns (string)',
  'function ownerOf(uint256 tokenId) view returns (address)',
  'function getAgentOwner(uint256 agentId) view returns (address)',
  'function getAgentMetadata(uint256 agentId) view returns ((string,bytes)[] metadata)',
  'function totalAgents() view returns (uint256)',
  // ── canonical ERC-8004 标准（setAgentURI 系列，erc-8004/erc-8004-contracts）──
  // 仅在目标链部署的是标准注册表时可用；历史 / 早期 draft 注册表没有这些方法。
  'function getMetadata(uint256 agentId, string metadataKey) view returns (bytes)',
  'function setMetadata(uint256 agentId, string metadataKey, bytes metadataValue)',
  'function setAgentURI(uint256 agentId, string newURI)',
  'function getAgentWallet(uint256 agentId) view returns (address)',
  'function setAgentWallet(uint256 agentId, address newWallet, uint256 deadline, bytes signature)',
  'function unsetAgentWallet(uint256 agentId)',
  'function isAuthorizedOrOwner(address spender, uint256 agentId) view returns (bool)',
  'function getVersion() pure returns (string)',
  'event AgentRegistered(uint256 indexed agentId, address indexed creator, string tokenURI)',
  'event Transfer(address indexed from, address indexed to, uint256 indexed tokenId)',
  'event URIUpdated(uint256 indexed agentId, string newURI, address indexed updatedBy)',
  'event MetadataSet(uint256 indexed agentId, string indexed indexedMetadataKey, string metadataKey, bytes metadataValue)',
]

// ERC8004SubscriptionManager.SubscriptionPlan tuple:
// (planId, agentId, name, description, planType, token, subscriptionPrice,
//  usagePrice, billingPeriod, maxUsage, totalUsageLimit, isActive, createdAt,
//  platformFeePercentage)
const PLAN_TUPLE = '((uint256,uint256,string,string,uint8,address,uint256,uint256,uint8,uint256,uint256,bool,uint256,uint256))'

const SUBSCRIPTION_ABI = [
  `function getPlan(uint256 planId) view returns ${PLAN_TUPLE}`,
  'function identityRegistry() view returns (address)',
  'event PlanCreated(uint256 indexed planId, uint256 indexed agentId, string name, uint8 planType, address token, uint256 subscriptionPrice, uint256 usagePrice, uint8 billingPeriod, uint256 platformFeePercentage)',
  'event PlatformFeeUpdated(uint256 indexed agentId, uint256 oldFee, uint256 newFee, address indexed updatedBy, uint256 timestamp)',
]

// ERC8004SubscriptionManager.Subscription tuple:
// (subscriptionId, planId, agentId, subscriber, status, planType, startDate,
//  nextBillingDate, endDate, currentPeriodUsage, totalUsage, remainingUsage,
//  totalPaid, createdAt, lastPaymentDate, paymentToken)
const SUBSCRIPTION_TUPLE = '((uint256,uint256,uint256,address,uint8,uint8,uint256,uint256,uint256,uint256,uint256,uint256,uint256,uint256,uint256,address))'

const SUBSCRIPTION_DETAIL_ABI = [
  `function getSubscription(uint256 subscriptionId) view returns ${SUBSCRIPTION_TUPLE}`,
  `function getPlan(uint256 planId) view returns ${PLAN_TUPLE}`,
  'event SubscriptionCreated(uint256 indexed subscriptionId, uint256 indexed planId, uint256 indexed agentId, address subscriber, uint8 planType, uint256 startDate, uint256 nextBillingDate)',
  'event SubscriptionRenewed(uint256 indexed subscriptionId, uint256 indexed planId, address subscriber, uint256 amount, uint256 nextBillingDate)',
  'event SubscriptionCancelled(uint256 indexed subscriptionId, uint256 indexed planId, address subscriber, uint256 cancelledAt)',
]

/**
 * On-chain `SubscriptionStatus` (new contract) → legacy DB status vocabulary.
 * `chain_subscriptions.status` is consumed by stats SQL and auto-renew
 * (1=active, 2=expired, 3=cancelled, 0=inactive), so the indexer normalizes:
 *   0 Active → 1 · 1 Cancelled → 3 · 2 Expired → 2 · 3 PaymentFailed → 0 · 4 Suspended → 0
 */
const CHAIN_STATUS_TO_DB: Record<number, number> = { 0: 1, 1: 3, 2: 2, 3: 0, 4: 0 }

/** On-chain `BillingPeriod` enum → DB period name. */
const BILLING_PERIOD_NAMES = ['day', 'week', 'month', 'quarter', 'year']

// ── Structured metadata extraction ──────────────────────────────────────────

const str = (v: unknown) => (typeof v === 'string' ? v : '')
const arr = (v: unknown) => (Array.isArray(v) ? v.map(String) : [])

function parseCreatedAt(parsed: Record<string, unknown> | null): number {
  const v = parsed?.created_at ?? parsed?.createdAt
  if (typeof v === 'number') return Math.floor(v)
  if (typeof v === 'string') {
    const t = Date.parse(v)
    if (!Number.isNaN(t)) return Math.floor(t / 1000)
  }
  return 0
}

// Normalize parsed tokenURI JSON into structured metadata.
// Exported for reuse by the MCP server.
export function extractMetadata(parsed: Record<string, unknown> | null, agentId: number) {
  return {
    name: str(parsed?.name) || `Agent ${agentId}`,
    description: str(parsed?.description),
    tags: arr(parsed?.tags),
    capabilities: arr(parsed?.capabilities),
    skills: arr(parsed?.skills),
    category: str(parsed?.category) || 'other',
    isActive:
      typeof parsed?.isActive === 'boolean' ? parsed.isActive
      : typeof parsed?.is_active === 'boolean' ? parsed.is_active
      : true,
    agentCreatedAt: parseCreatedAt(parsed),
  }
}

// ── On-chain `skills` attribute ─────────────────────────────────────────────
// Publishers may declare skills as an on-chain attribute (set at registration via
// registerWithMetadata, or later via IdentityRegistry.setMetadata). The indexer
// hex-decodes the attribute to UTF-8 text, so the value is expected to be JSON.
// Two shapes are supported, so a publisher chooses display vs. runtime:
//   - SkillDef[] — [{ name, description, inputSchema, execution? }, …] → hosted runs
//     (merged into metadata_json.attributes.skills, which the Conversation Service
//     turns into callable tools for agentId-mode runs)
//   - string[]   — skill names → marketplace display (the `skills` column)
// Anything else (malformed JSON, non-array, empty, mixed array) is ignored.

export type ParsedSkillsAttribute =
  | { kind: 'defs'; defs: Record<string, unknown>[] }
  | { kind: 'names'; names: string[] }

/** A skill def is any object carrying a non-empty string `name`. */
function isSkillDef(v: unknown): v is Record<string, unknown> {
  return (
    typeof v === 'object' && v !== null && !Array.isArray(v) &&
    typeof (v as Record<string, unknown>).name === 'string' &&
    Boolean((v as Record<string, unknown>).name)
  )
}

/** Parse the UTF-8 `skills` attribute value (see the shape notes above). */
export function parseSkillsAttribute(raw: string | null | undefined): ParsedSkillsAttribute | null {
  const text = typeof raw === 'string' ? raw.trim() : ''
  if (!text) return null

  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return null
  }
  if (!Array.isArray(parsed) || parsed.length === 0) return null

  if (parsed.every((v) => typeof v === 'string' && v)) {
    return { kind: 'names', names: parsed as string[] }
  }
  if (parsed.every(isSkillDef)) {
    return { kind: 'defs', defs: parsed as Record<string, unknown>[] }
  }
  return null
}

// ── Upsert ──────────────────────────────────────────────────────────────────

/**
 * 读某个 agent 当前的 owner。
 *
 * **一律优先 ERC-721 `ownerOf`**：legacy 注册表的 `getAgentOwner` 是注册时的快照
 * （`contracts/legacy/src/IdentityRegistry.sol` 的 `_agentOwner[agentId]` 只在 `register`
 * 写一次，NFT 转手后不更新），拿它做增量同步会让 `agents.owner` 永远停在铸造时的首任
 * owner —— 也就是「agent 转手不回写」的根因。仅在目标合约没有 `ownerOf` 时才回退该视图。
 */
export async function readAgentOwnerOnChain(
  contract: ethers.Contract,
  agentId: number,
  flavor: RegistryFlavor,
): Promise<string | null> {
  const erc721 = (await contract.ownerOf(agentId).catch(() => null)) as string | null
  if (erc721 && erc721 !== ZERO_ADDRESS) return erc721
  if (flavor !== 'legacy') return null
  const legacy = (await contract.getAgentOwner(agentId).catch(() => null)) as string | null
  return legacy && legacy !== ZERO_ADDRESS ? legacy : null
}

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

  await pool.query(
    `INSERT INTO agents (chain, id, owner, name, description, tags, capabilities, skills, category, is_active, agent_created_at, token_uri, metadata_json, payout_address, synced_at, updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$3,NOW(),NOW())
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
      chain, agentId, owner, name, description, tags, capabilities, skills,
      category, isActive, agentCreatedAt, tokenURI, JSON.stringify(metadataJson),
    ]
  )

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

/** 移除被销毁的 agent（Transfer → 0x0 burn 事件）。 */
export async function removeAgent(agentId: number, chain: ChainKey = DEFAULT_CHAIN): Promise<void> {
  const pool = getPool()
  await pool.query('DELETE FROM agents WHERE chain = $1 AND id = $2', [chain, agentId])
}

// ── Owner 对账（修复存量滞后）───────────────────────────────────────────────

/**
 * 用链上 `ownerOf` 校正 `agents` 表里已有行的 owner。
 *
 * 事件监听只覆盖「进程在线 + 白名单内 + DB 能读到」的 Transfer，以下场景仍会滞后：
 *   · 停机 / 滚动重启窗口内发生的转移（游标续扫能补，但历史缺口无法保证）；
 *   · canonical 链上不在 `CANONICAL_AGENT_WHITELIST` 的 id（事件与全量同步都会跳过）；
 *   · DB 行的 id 在链上已不存在（`ownerOf` revert 被吞成「同步 0 条」）。
 * 因此每次启动（以及 `POST /api/v1/agents-sync`）额外做一次按行对账，成本 = 行数 × 1 次 `ownerOf`。
 *
 * 只改 `owner`：`payout_address` 仍等于旧 owner（默认值）时跟随，自定义收款地址不动。
 */
export async function reconcileAgentOwners(chain: ChainKey = DEFAULT_CHAIN): Promise<{ checked: number; fixed: number }> {
  if (!chainConfigured(chain)) return { checked: 0, fixed: 0 }
  const contract = new ethers.Contract(CHAINS[chain].identityRegistry, IDENTITY_ABI, chainProvider(chain))
  const flavor = await detectFlavor(chain, contract)

  const { rows } = await getPool().query<{ id: number; owner: string | null }>(
    `SELECT id, owner FROM agents WHERE chain = $1`,
    [chain]
  )

  let fixed = 0
  for (const row of rows) {
    const agentId = Number(row.id)
    const onChain = await readAgentOwnerOnChain(contract, agentId, flavor)
    if (!onChain || onChain.toLowerCase() === String(row.owner ?? '').toLowerCase()) continue

    const res = await getPool().query(
      `UPDATE agents SET owner = $3,
         payout_address = CASE
           WHEN payout_address IS NULL OR LOWER(payout_address) = LOWER($2) THEN $3
           ELSE payout_address
         END,
         synced_at = NOW(), updated_at = NOW()
       WHERE chain = $1 AND id = $4`,
      [chain, row.owner, onChain, agentId]
    )
    fixed += res.rowCount ?? 0
    console.log(`[agent-indexer] owner reconciled #${agentId} on ${chain}: ${row.owner} → ${onChain}`)
  }
  return { checked: rows.length, fixed }
}

/** 对全部市场链做 owner 对账。 */
export async function reconcileAllAgentOwners(): Promise<{ checked: number; fixed: number }> {
  let checked = 0
  let fixed = 0
  for (const chain of MARKET_CHAINS) {
    const r = await reconcileAgentOwners(chain).catch((err) => {
      console.error(`[agent-indexer] owner reconcile failed [${chain}]:`, (err as Error).message)
      return { checked: 0, fixed: 0 }
    })
    checked += r.checked
    fixed += r.fixed
  }
  return { checked, fixed }
}

// ── Event-driven incremental sync watcher ──────────────────────────────────

/**
 * 日志轮询器 —— 替代 ethers `contract.on()`。
 *
 * 公共 RPC（publicnode 等）对 `eth_newFilter` 要求个人 token，直接返回
 * `Archive requests require a personal token`，导致事件订阅整体失效。这里改用
 * `eth_getLogs`（queryFilter）按固定间隔拉取最近区块：不依赖 filter id，
 * 也不请求历史状态，公共节点可用。
 *
 * 基线：传了 `cursor` 的 poller 有持久化游标（`indexer_cursors`），重启后从上次扫到的块
 * 续扫，停机窗口内的事件不丢；未传时沿用「启动时最新块」，更早的事件由各
 * `sync*History()` 的启动回填补齐。
 *
 * 限流（Keel 上游 publicnode 仅 60 rpm）防控：
 *  - 每链只开一个 poller，多个事件用 OR topics 合并成一次 `eth_getLogs`；
 *  - 30s 一轮；失败指数退避（30s → 300s），避免 503 时形成重试风暴；
 *  - 仅 pm2 集群的 0 号实例启动（见 indexerOwner()）。
 */
const POLL_INTERVAL_MS = 30_000
const POLL_CHUNK_BLOCKS = 2_000
/** 单次 eth_getLogs 的最小跨度（上游按「结果条数」限流时，最终退到逐块请求）。 */
const MIN_GETLOGS_SPAN = 1
/**
 * 同一链两次 eth_getLogs 之间的最小间隔。上游（Keel / 公共节点）会对**并发**
 * getLogs 直接返回 `limit exceeded`，而每链同时有 agent / plan / fee / subscription
 * 四个轮询器在同一个 30s tick 上触发，串行 + 间隔可避免它们互相踩踏。
 */
const GETLOGS_GAP_MS = 250
/**
 * 历史回填时两块之间的间隔。Keel 单 key 上限 60 rpm，回填是连续串行请求，
 * 且同一个 key 还要供 watcher / 余额查询 / 用户请求共用。取 1.5s（≈40 rpm）
 * 留出余量；若压到 1.1s（≈54 rpm）再叠加其他流量，就会出现 RPM_EXHAUSTED，
 * 使回填末尾的 getPlan / getSubscription 失败（表现为「找到事件但 upsert 0 条」）。
 */
const HISTORY_BACKFILL_DELAY_MS = 1_500
// 公共 RPC 是负载均衡的多节点，`eth_blockNumber` 与紧随其后的 `eth_getLogs`
// 可能落到链头相差数块的节点上（BSC 实测差过 9 块），直接取 latest 会偶发
// "block range extends beyond current head block"。先留 2 块边距，命中该错误时
// 再按重新读取的链头收缩重试（见 startLogPoller 的 tick）。
const POLL_HEAD_LAG = 2

/** `indexer_cursors.name`：IdentityRegistry Transfer 游标（每链一行）。 */
const AGENT_TRANSFER_CURSOR = 'agent-transfer'
/** `indexer_cursors.name`：PlanCreated / SubscriptionCreated 历史扫描游标。 */
const PLAN_HISTORY_CURSOR = 'plan-history'
const SUBSCRIPTION_HISTORY_CURSOR = 'subscription-history'

/**
 * 每链「当前可用的 getLogs 跨度」。上游对单次请求返回的结果条数 / 区块跨度有
 * 隐藏上限，超限报 `limit exceeded`；命中后把跨度减半并记住，后续请求沿用。
 */
const logSpanByChain = new Map<ChainKey, number>()
/** 每链 getLogs 串行队列的队尾（避免并发请求被上游判为限流）。 */
const logQueueByChain = new Map<ChainKey, Promise<void>>()

function getLogSpan(chain: ChainKey): number {
  return logSpanByChain.get(chain) ?? POLL_CHUNK_BLOCKS
}

/**
 * 上游「跨度 / 结果条数超限」类错误（可通过缩小跨度解决，不是配额耗尽）。
 * 注意排除 429 / `too many requests` —— 那是速率限制，缩小跨度只会让它更慢。
 */
function isGetLogsLimitError(err: unknown): boolean {
  const msg = (err as Error)?.message ?? ''
  if (/rate limit|RPM_EXHAUSTED|too many requests|HTTP 429/i.test(msg)) return false
  return /limit exceeded|response size|too many (results|logs|blocks|entries)|range .*(too large|exceed)/i.test(msg)
}

/** 负载均衡节点链头不一致导致的越界错误（换个更靠后的 toBlock 重试即可）。 */
function isHeadLagError(err: unknown): boolean {
  return /beyond current head/i.test((err as Error)?.message ?? '')
}

/** 临时性传输错误（退避后重试；与「跨度超限」区分，不缩小跨度）。 */
function isTransientLogError(err: unknown): boolean {
  const msg = (err as Error)?.message ?? ''
  return /RPM_EXHAUSTED|rate limit|too many requests|HTTP 429|HTTP 50[234]|ETIMEDOUT|ECONNRESET|fetch failed|socket hang up/i.test(msg)
}

/** 同一链的 getLogs 串行执行，并在两次请求之间留出 GETLOGS_GAP_MS。 */
async function withChainLogLock<T>(chain: ChainKey, fn: () => Promise<T>): Promise<T> {
  const prev = logQueueByChain.get(chain) ?? Promise.resolve()
  let release!: () => void
  const gate = new Promise<void>((resolve) => { release = resolve })
  logQueueByChain.set(chain, prev.then(() => gate))
  await prev
  try {
    return await fn()
  } finally {
    await new Promise((resolve) => setTimeout(resolve, GETLOGS_GAP_MS))
    release()
  }
}

/**
 * 拉取 [from, to] 的日志，带两类自愈：
 *   1. 上游报跨度 / 结果超限 → 该链跨度减半，重试**同一段**（不丢块）；
 *   2. 上游 429/503/超时 → 退避重试（最多 3 次），之后才上抛。
 * 调用方（轮询器 / 回填）在成功后才推进游标，失败即停在原地等下一轮。
 */
async function fetchLogsAdaptive(
  chain: ChainKey,
  from: number,
  to: number,
  fetch: (fromBlock: number, toBlock: number) => Promise<ethers.Log[]>,
): Promise<ethers.Log[]> {
  const logs: ethers.Log[] = []
  let cursor = from
  let transientAttempts = 0
  while (cursor <= to) {
    const span = Math.min(getLogSpan(chain), to - cursor + 1)
    const end = cursor + span - 1
    try {
      const chunk = await withChainLogLock(chain, () => fetch(cursor, end))
      logs.push(...chunk)
      cursor = end + 1
      transientAttempts = 0
    } catch (err) {
      if (isGetLogsLimitError(err) && span > MIN_GETLOGS_SPAN) {
        const next = Math.max(MIN_GETLOGS_SPAN, Math.floor(span / 2))
        logSpanByChain.set(chain, next)
        console.warn(
          `[agent-indexer] ${chain} getLogs ${cursor}-${end} rejected (${(err as Error).message.slice(0, 120)}), span ${span} → ${next}`
        )
        continue
      }
      if (isTransientLogError(err) && transientAttempts < 3) {
        transientAttempts += 1
        const wait = 2_000 * transientAttempts
        console.warn(
          `[agent-indexer] ${chain} getLogs ${cursor}-${end} transient failure (${(err as Error).message.slice(0, 120)}), retry in ${wait}ms`
        )
        await new Promise((resolve) => setTimeout(resolve, wait))
        continue
      }
      throw err
    }
  }
  return logs
}

const pollTimers: NodeJS.Timeout[] = []

/** 集群下只让 0 号实例跑 indexer（见 lib/instance.ts）。 */
const indexerOwner = isPrimaryInstance

/** 读持久化游标（`indexer_cursors`）；无记录返回 null。 */
async function readIndexerCursor(name: string, chain: ChainKey): Promise<number | null> {
  const { rows } = await getPool().query(
    `SELECT last_block FROM indexer_cursors WHERE name = $1 AND chain = $2`,
    [name, chain]
  )
  if (rows.length === 0) return null
  return Number(rows[0].last_block)
}

/** 写持久化游标，单调前进（并发 / 重放不会回退）。 */
async function writeIndexerCursor(name: string, chain: ChainKey, block: number): Promise<void> {
  await getPool().query(
    `INSERT INTO indexer_cursors (name, chain, last_block, updated_at)
     VALUES ($1, $2, $3, NOW())
     ON CONFLICT (name, chain) DO UPDATE SET
       last_block = GREATEST(indexer_cursors.last_block, EXCLUDED.last_block),
       updated_at = NOW()`,
    [name, chain, block]
  )
}

function startLogPoller(opts: {
  label: string
  chain: ChainKey
  provider: ethers.JsonRpcProvider
  contract: ethers.Contract
  filter: ethers.DeferredTopicFilter | ethers.DeferredTopicFilter[]
  /**
   * 追加的 topics（从 topic1 起）。用于把服务端过滤下推到 RPC，
   * 例如 canonical IdentityRegistry 只订阅白名单 tokenId 的 Transfer，
   * 避免把共享单例上海量无关日志拉回来（BSC 上会直接触发 limit exceeded）。
   */
  extraTopics?: (string | string[] | null)[]
  /** 逐条处理事件；返回 Promise 时 poller 会等它落库后再推进游标。 */
  onLog: (log: ethers.EventLog) => void | Promise<void>
  /**
   * 持久化游标（`indexer_cursors`）。给了它，进程重启后从上次扫到的块续扫，
   * 停机窗口内的事件不会丢；首次运行从 `fromBlock` 起（0 = 从当前链头开始，避免扫全链）。
   */
  cursor?: { name: string; chain: ChainKey; fromBlock: number }
}): void {
  const { label, chain, provider, contract, filter, extraTopics, onLog, cursor } = opts
  const address = opts.contract.target as string
  const filters = Array.isArray(filter) ? filter : [filter]
  // topic0 = 事件签名哈希；本文件所有 filter 都不带索引参数过滤，直接取 fragment 即可
  // （DeferredTopicFilter.getTopicFilter() 返回 Promise，不能在这里同步用）。
  const topic0 = filters.map(f => f.fragment.topicHash)
  const topics = topic0.length === 1 ? [topic0[0]] : [topic0]
  const allTopics = extraTopics ? [...topics, ...extraTopics] : topics

  let lastBlock: number | null = null
  let running = false
  let lastWarnAt = 0
  let failures = 0
  let nextAttempt = 0

  const tick = async () => {
    if (running || Date.now() < nextAttempt) return
    running = true
    try {
      const latest = await provider.getBlockNumber()
      let safeLatest = Math.max(0, latest - POLL_HEAD_LAG)
      if (lastBlock === null) {
        // 有持久化游标 → 从上次扫到的块续扫（停机窗口的事件不丢）；否则首次运行，
        // 配了起始块就从起始块扫，未配则从当前链头开始（不扫全链）。
        const saved = cursor ? await readIndexerCursor(cursor.name, cursor.chain) : null
        if (saved !== null) {
          lastBlock = saved
          console.log(`[agent-indexer] ${label} resume from block ${saved}`)
        } else if (cursor && cursor.fromBlock > 0) {
          lastBlock = Math.min(cursor.fromBlock - 1, safeLatest)
          console.log(`[agent-indexer] ${label} history scan from block ${cursor.fromBlock}`)
        } else {
          lastBlock = safeLatest
          failures = 0
          return
        }
        failures = 0
      }
      while (lastBlock < safeLatest) {
        const from = lastBlock + 1
        const to = Math.min(from + POLL_CHUNK_BLOCKS - 1, safeLatest)
        let logs: ethers.Log[]
        try {
          logs = await fetchLogsAdaptive(chain, from, to, (fromBlock, toBlock) =>
            provider.getLogs({ address, topics: allTopics, fromBlock, toBlock })
          )
        } catch (err) {
          // 负载均衡节点链头不一致：按最新链头收缩后重试，不计入失败退避。
          if (isHeadLagError(err)) {
            const refreshed = await provider.getBlockNumber().catch(() => null)
            const shrunk = Math.max(lastBlock, (refreshed ?? safeLatest) - POLL_HEAD_LAG)
            if (shrunk > lastBlock) {
              safeLatest = shrunk
              continue
            }
          }
          throw err
        }
        for (const log of logs) {
          let parsed
          try {
            parsed = contract.interface.parseLog({ topics: [...log.topics], data: log.data })
          } catch {
            continue
          }
          if (!parsed) continue
          // 等落库完成再推进游标：否则崩在 upsert 与写游标之间会永久漏掉该事件。
          await onLog({ ...log, args: parsed.args } as unknown as ethers.EventLog)
        }
        lastBlock = to
        if (cursor) {
          await writeIndexerCursor(cursor.name, cursor.chain, to)
          // 追历史时逐块退避：与 sync*History 同口径，别把公共 RPC 的 60 rpm 打满。
          if (safeLatest - to > POLL_CHUNK_BLOCKS) {
            await new Promise((r) => setTimeout(r, HISTORY_BACKFILL_DELAY_MS))
          }
        }
      }
      failures = 0
    } catch (err) {
      // 限流 / 临时故障：指数退避（30s × 2^n，上限 300s），每分钟最多告警一次。
      failures = Math.min(failures + 1, 4)
      nextAttempt = Date.now() + Math.min(POLL_INTERVAL_MS * 2 ** failures, 300_000)
      if (Date.now() - lastWarnAt > 60_000) {
        lastWarnAt = Date.now()
        console.warn(`[agent-indexer] ${label} poll failed:`, (err as Error).message)
      }
    } finally {
      running = false
    }
  }

  const timer = setInterval(() => { void tick() }, POLL_INTERVAL_MS)
  timer.unref?.()
  pollTimers.push(timer)
}

/** 停止全部轮询（优雅退出 / 测试清理）。 */
export function stopSyncPollers(): void {
  for (const t of pollTimers) clearInterval(t)
  pollTimers.length = 0
}

/**
 * Watch IdentityRegistry Transfer events on all market chains and keep the
 * agents table fresh:
 * - mint / ownership transfer (to != 0x0) → upsert the agent (re-reads chain state)
 * - burn (to == 0x0) → remove the agent row
 * Covers AgentRegistered indirectly (mint emits Transfer from 0x0).
 */
export function startAgentSyncWatchers(): void {
  for (const chain of MARKET_CHAINS) {
    if (!chainConfigured(chain)) {
      console.warn(`[agent-indexer] ${chain} not configured yet — agent watcher skipped`)
      continue
    }

    const provider = chainProvider(chain)
    const contract = new ethers.Contract(CHAINS[chain].identityRegistry, IDENTITY_ABI, provider)

    // canonical 是跨项目共享单例（BSC 38 万+ agent），全量 Transfer 每秒都有大量
    // 无关日志；必须把白名单 tokenId 下推到 topic3 由 RPC 过滤，否则单次 getLogs
    // 就会因结果条数超限被上游拒绝（`limit exceeded`）。白名单为空时直接不订阅
    // （身份/归属由 syncAgents 白名单同步 + reconcileAllAgentOwners 兜底）。
    const whitelist = CHAINS[chain].agentWhitelist
    const canonical = isCanonicalIdentity(chain)
    const extraTopics = canonical
      ? [null, null, whitelist.map((id) => ethers.toBeHex(id, 32))]
      : undefined

    if (canonical && whitelist.length === 0) {
      console.warn(
        `[agent-indexer] ${chain} identity is canonical but CANONICAL_AGENT_WHITELIST is empty — agent Transfer watcher skipped`
      )
      continue
    }

    startLogPoller({
      label: `agent Transfer [${chain}]`,
      chain,
      provider,
      contract,
      filter: contract.filters.Transfer(),
      extraTopics,
      onLog: async (log) => {
        const to = String(log.args.to)
        const agentId = Number(log.args.tokenId)
        if (!isIndexableAgent(chain, agentId)) return
        if (to.toLowerCase() === ZERO_ADDRESS) {
          await removeAgent(agentId, chain)
          return
        }
        // 抛错则整块重试（游标不前进），避免「事件丢了但游标已过」的静默滞后。
        const ok = await syncAgentId(agentId, chain)
        if (!ok) console.warn(`[agent-indexer] sync returned nothing for #${agentId} on ${chain}`)
      },
      // 游标持久化：重启后从上次扫到的块续扫，不再丢弃停机窗口内的 Transfer。
      // 首次运行（无游标）从链头开始而不是 `identitySyncFromBlock`：那是全量同步的
      // 起点，BSC 上意味着 160 万块、800 次 getLogs，会和 agent-discovery / 订阅
      // 轮询抢 60 rpm 的公共 RPC。历史归属由启动时的 reconcileAllAgentOwners 兜底。
      cursor: { name: AGENT_TRANSFER_CURSOR, chain, fromBlock: 0 },
    })

    console.log(`[agent-indexer] Event-driven sync watcher started for ${chain}`)
  }

  // 启动对账：事件只覆盖进程在线期间，先用链上 owner 校正已有行（修复历史滞后）。
  // 集群下仅 0 号实例执行，避免 N 份重复的 ownerOf 请求。
  if (!indexerOwner()) return
  void reconcileAllAgentOwners()
    .then(({ checked, fixed }) => {
      if (checked > 0) console.log(`[agent-indexer] Owner reconcile: ${fixed}/${checked} rows updated`)
    })
    .catch(err => console.error('[agent-indexer] Owner reconcile failed:', (err as Error).message))
}

// ── Plans sync (SubscriptionManager) ────────────────────────────────────────
// The SubscriptionManager has no "list plans by agent" view, so we maintain a
// plans table from PlanCreated events (same event-driven pattern as agents).

/** 从链上读一次套餐详情；RPM 冷却时短暂重试。 */
async function readPlanOnChain(contract: ethers.Contract, planId: number): Promise<unknown> {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      return await contract.getPlan(planId)
    } catch (err) {
      if (attempt === 1) {
        console.warn(`[agent-indexer] getPlan(${planId}) failed: ${(err as Error).message}`)
        return null
      }
      await new Promise((r) => setTimeout(r, 1_500))
    }
  }
  return null
}

/** Fetch one plan from chain and upsert it into the plans table. */
async function fetchAndUpsertPlan(planId: number, contract: ethers.Contract, chain: ChainKey = DEFAULT_CHAIN): Promise<boolean> {
  const pool = getPool()

  const raw = await readPlanOnChain(contract, planId)
  if (!raw) return false
  // ethers v6 tuple → [planId, agentId, name, description, planType, token,
  // subscriptionPrice, usagePrice, billingPeriod, maxUsage, totalUsageLimit,
  // isActive, createdAt, platformFeePercentage]
  const [, agentId, name, description, planType, token, subscriptionPrice, usagePrice,
    billingPeriod, maxUsage, totalUsageLimit, active, , platformFee] = raw as [
    bigint, bigint, string, string, bigint, string, bigint, bigint, bigint,
    bigint, bigint, boolean, bigint, bigint,
  ]
  // New contract has no `creator` field — the plan creator is the identity owner.
  const creator = await fetchAgentOwner(contract, Number(agentId))
  const period = BILLING_PERIOD_NAMES[Number(billingPeriod)] ?? 'month'
  // 链上是 legacy agentId，表里统一 canonical id（见 resolveCanonicalAgentId）。
  const canonicalAgentId = await resolveCanonicalAgentId(chain, Number(agentId))

  await pool.query(
    `INSERT INTO subscription_plans (chain, plan_id, agent_id, creator, name, description,
       plan_type, price, usage_price, period, pay_token, trial_days, max_usage,
       total_usage_limit, platform_fee_bps, active, updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,0,$12,$13,$14,$15,NOW())
     ON CONFLICT (chain, plan_id) DO UPDATE SET
       agent_id = EXCLUDED.agent_id,
       creator = EXCLUDED.creator,
       name = EXCLUDED.name,
       description = EXCLUDED.description,
       plan_type = EXCLUDED.plan_type,
       price = EXCLUDED.price,
       usage_price = EXCLUDED.usage_price,
       period = EXCLUDED.period,
       pay_token = EXCLUDED.pay_token,
       trial_days = EXCLUDED.trial_days,
       max_usage = EXCLUDED.max_usage,
       total_usage_limit = EXCLUDED.total_usage_limit,
       platform_fee_bps = EXCLUDED.platform_fee_bps,
       active = EXCLUDED.active,
       updated_at = NOW()`,
    [
      chain, planId, canonicalAgentId, creator, name, description,
      Number(planType), subscriptionPrice.toString(), usagePrice.toString(), period, token,
      maxUsage.toString(), totalUsageLimit.toString(), Number(platformFee), active,
    ]
  )
  return true
}

/**
 * 平台费率变更 → 回写该 agent 的全部 plan。
 *
 * 合约的 `setAgentPlatformFee` 会遍历 agent 名下**每个 plan**各发一次
 * `PlatformFeeUpdated`（旧值不同、新值相同），因此这里按 agentId 一次性
 * UPDATE 即可；重复事件天然幂等。
 *
 * 事件携带的是 legacy agentId，落库前先换成 canonical id。若该 agent 的
 * plan 尚未索引（UPDATE 影响 0 行），随后的 PlanCreated 回填会用链上实时
 * 值覆盖，最终一致。
 */
async function applyPlatformFeeUpdate(
  chain: ChainKey,
  onChainAgentId: number,
  feePercentage: number,
): Promise<number> {
  const canonicalAgentId = await resolveCanonicalAgentId(chain, onChainAgentId)
  const { rowCount } = await getPool().query(
    `UPDATE subscription_plans
        SET platform_fee_bps = $3, updated_at = NOW()
      WHERE chain = $1 AND agent_id = $2 AND platform_fee_bps <> $3`,
    [chain, canonicalAgentId, feePercentage]
  )
  return rowCount ?? 0
}

/** Resolve the identity owner of an agent through the manager's identityRegistry. */
async function fetchAgentOwner(contract: ethers.Contract, agentId: number): Promise<string> {
  try {
    const registry = (await contract.identityRegistry()) as string
    const identity = new ethers.Contract(registry, ['function ownerOf(uint256 tokenId) view returns (address)'], contract.runner)
    return (await identity.ownerOf(agentId)) as string
  } catch {
    return ethers.ZeroAddress
  }
}

/**
 * Backfill the subscription_plans table from PlanCreated history (runs once on boot).
 *
 * 与 `syncSubscriptionHistory` 同口径：单次大跨度 `eth_getLogs` 会被 Keel 上游
 * 以 `limit exceeded` / 503 拒绝，旧实现 `.catch(() => [])` 会把它吞成「0 条」，
 * 因此必须分块 + 背压，并把失败显式打出来。
 */
export async function syncPlanHistory(): Promise<number> {
  if (!indexerOwner()) return 0
  let total = 0
  for (const chain of MARKET_CHAINS) {
    if (!chainConfigured(chain)) continue

    const provider = chainProvider(chain)
    const contract = new ethers.Contract(CHAINS[chain].subscriptionManager, SUBSCRIPTION_ABI, provider)
    const fromBlock = CHAINS[chain].plansSyncFromBlock

    let head: number
    try {
      head = await provider.getBlockNumber()
    } catch (err) {
      console.error(`[agent-indexer] plan history head failed [${chain}]:`, (err as Error).message)
      continue
    }
    const latest = Math.max(fromBlock, head - POLL_HEAD_LAG)

    const savedCursor = await readIndexerCursor(PLAN_HISTORY_CURSOR, chain)
    const startBlock = savedCursor !== null ? Math.max(savedCursor + 1, fromBlock) : fromBlock
    if (startBlock > latest) {
      console.log(`[agent-indexer] Plan history sync [${chain}]: up to date at block ${savedCursor}`)
      continue
    }

    const logs: ethers.EventLog[] = []
    let scannedTo = startBlock - 1
    let failedAt: number | null = null
    for (let from = startBlock; from <= latest; from += POLL_CHUNK_BLOCKS) {
      const to = Math.min(from + POLL_CHUNK_BLOCKS - 1, latest)
      let chunk: ethers.Log[]
      try {
        chunk = await fetchLogsAdaptive(chain, from, to, (a, b) =>
          contract.queryFilter(contract.filters.PlanCreated(), a, b) as Promise<ethers.Log[]>
        )
      } catch (err) {
        // 失败即停：游标停在最后成功的块，下次启动从该处续扫（不静默留缺口）。
        failedAt = from
        console.warn(
          `[agent-indexer] plan history paused [${chain}] at ${from}: ${(err as Error).message.slice(0, 200)}`
        )
        break
      }
      logs.push(...(chunk as ethers.EventLog[]))
      scannedTo = to
      // 持久化游标：后续启动只补新区块，不再重扫「部署块 → 链头」的百万级区间。
      await writeIndexerCursor(PLAN_HISTORY_CURSOR, chain, to)
      await new Promise((r) => setTimeout(r, HISTORY_BACKFILL_DELAY_MS))
    }
    if (logs.length === 0) {
      console.log(
        `[agent-indexer] Plan history sync [${chain}]: 0 logs (scanned ${startBlock}-${scannedTo}` +
          `${failedAt !== null ? `, paused at ${failedAt}` : ''})`
      )
      continue
    }

    const results = await Promise.allSettled(
      logs.map((log) => fetchAndUpsertPlan(Number(log.args.planId), contract, chain))
    )
    const ok = results.filter(r => r.status === 'fulfilled' && r.value).length
    results
      .filter((r): r is PromiseRejectedResult => r.status === 'rejected')
      .slice(0, 3)
      .forEach((r) => console.warn(`[agent-indexer] plan upsert failed [${chain}]: ${String(r.reason).slice(0, 200)}`))
    total += ok
    console.log(
      `[agent-indexer] Plan history sync [${chain}]: ${ok}/${logs.length} plans (scanned ${startBlock}-${scannedTo}` +
        `${failedAt !== null ? `, paused at ${failedAt}` : ''})`
    )
  }
  return total
}

/** Watch SubscriptionManager PlanCreated events on all market chains → keep the plans table fresh. */
export function startPlanSyncWatchers(): void {
  for (const chain of MARKET_CHAINS) {
    if (!chainConfigured(chain)) {
      console.warn(`[agent-indexer] ${chain} not configured yet — plan watcher skipped`)
      continue
    }

    const provider = chainProvider(chain)
    const contract = new ethers.Contract(CHAINS[chain].subscriptionManager, SUBSCRIPTION_ABI, provider)

    startLogPoller({
      label: `PlanCreated [${chain}]`,
      chain,
      provider,
      contract,
      filter: contract.filters.PlanCreated(),
      onLog: (log) => {
        const planId = Number(log.args.planId)
        fetchAndUpsertPlan(planId, contract, chain).then(ok => {
          if (!ok) console.warn(`[agent-indexer] plan sync returned nothing for #${planId} on ${chain}`)
        }).catch(err =>
          console.error(`[agent-indexer] plan sync failed for #${planId} on ${chain}:`, err.message)
        )
      },
    })

    // 平台费率变更：合约改费率时不重发 PlanCreated，只发 PlatformFeeUpdated。
    // 不监听的话 subscription_plans.platform_fee_bps 会永远停在建 plan 时的旧值
    // （例如费率清零后前端仍显示 2.5%）。
    startLogPoller({
      label: `PlatformFeeUpdated [${chain}]`,
      chain,
      provider,
      contract,
      filter: contract.filters.PlatformFeeUpdated(),
      onLog: (log) => {
        const agentId = Number(log.args.agentId)
        const newFee = Number(log.args.newFee)
        applyPlatformFeeUpdate(chain, agentId, newFee)
          .then((n) => {
            if (n > 0) {
              console.log(`[agent-indexer] platform fee → ${newFee} bps for agent #${agentId} on ${chain} (${n} plans)`)
            }
          })
          .catch((err) =>
            console.error(`[agent-indexer] platform fee sync failed for agent #${agentId} on ${chain}:`, err.message)
          )
      },
    })

    console.log(`[agent-indexer] Plan sync watcher started for ${chain}`)
  }
}

// ── Subscriptions sync (SubscriptionManager) ────────────────────────────────
// The contract has no "list subscriptions by agent" view, so the per-agent
// stats endpoint (GET /agents/:id/stats) cannot enumerate chain subscriptions
// directly. We maintain the chain_subscriptions table from SubscriptionCreated
// / SubscriptionRenewed / SubscriptionCancelled events (same pattern as plans).

/**
 * 链上事件/合约里带的是 legacy agentId（M2 canonical 身份迁移前），而 `agents.id`
 * 已是 canonical tokenId（见 055_agent_legacy_id.sql）。落 `chain_subscriptions` /
 * `subscription_plans` 前必须换成 canonical id，否则订阅会挂到不存在的 agent 上。
 * 未命中映射（canonical 原生 agent）时原样返回。
 */
async function resolveCanonicalAgentId(chain: ChainKey, onChainAgentId: number): Promise<number> {
  // canonical id 优先：当前索引的 SubscriptionManager 已是 canonical 扩展，事件里带的
  // 就是 canonical tokenId。只有该 id 在库里不是任何 agent.id 时，才回落到 legacy 映射，
  // 避免 legacy id（如 1..22）与 canonical id 撞号时把事件写到别的 agent 名下。
  const { rows } = await getPool().query(
    `SELECT
       (SELECT id FROM agents WHERE chain = $1 AND id = $2 LIMIT 1) AS direct_id,
       (SELECT id FROM agents WHERE chain = $1 AND legacy_agent_id = $2 LIMIT 1) AS legacy_id`,
    [chain, onChainAgentId]
  )
  const row = rows[0] ?? {}
  return Number(row.direct_id ?? row.legacy_id ?? onChainAgentId)
}

/** 从链上读一次订阅详情；RPC 限流时短暂重试（回填期间 provider key 可能处于冷却）。 */
async function readSubscriptionOnChain(
  contract: ethers.Contract,
  subscriptionId: number,
): Promise<unknown> {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      return await contract.getSubscription(subscriptionId)
    } catch (err) {
      if (attempt === 1) {
        console.warn(`[agent-indexer] getSubscription(${subscriptionId}) failed: ${(err as Error).message}`)
        return null
      }
      await new Promise((r) => setTimeout(r, 1_000))
    }
  }
  return null
}

/** Fetch one subscription from chain and upsert it into chain_subscriptions. */
async function fetchAndUpsertSubscription(subscriptionId: number, contract: ethers.Contract, chain: ChainKey = DEFAULT_CHAIN): Promise<boolean> {
  const pool = getPool()

  const raw = await readSubscriptionOnChain(contract, subscriptionId)
  if (!raw) return false
  // ethers v6 tuple → [subscriptionId, planId, agentId, subscriber, status,
  // planType, startDate, nextBillingDate, endDate, currentPeriodUsage,
  // totalUsage, remainingUsage, totalPaid, createdAt, lastPaymentDate, paymentToken]
  const [, planId, agentId, subscriber, status, , startDate, nextBillingDate, , , , , totalPaid, , , paymentToken] = raw as [
    bigint, bigint, bigint, string, bigint, bigint, bigint, bigint, bigint,
    bigint, bigint, bigint, bigint, bigint, bigint, string,
  ]

  const canonicalAgentId = await resolveCanonicalAgentId(chain, Number(agentId))

  // Billing period lives on the plan; the subscription only references planId.
  const plan = await contract.getPlan(planId).catch(() => null)
  const billingPeriod = plan ? Number(plan[8]) : 2 // default: monthly
  const period = BILLING_PERIOD_NAMES[billingPeriod] ?? 'month'
  // New contract settles funds immediately (no escrow), so funds_released = true.
  const dbStatus = CHAIN_STATUS_TO_DB[Number(status)] ?? 0

  await pool.query(
    `INSERT INTO chain_subscriptions (chain, subscription_id, agent_id, subscriber, status, started_at, expires_at, period, pay_token, amount_wei, plan_id, funds_released, updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,NOW())
     ON CONFLICT (chain, subscription_id) DO UPDATE SET
       agent_id = EXCLUDED.agent_id,
       subscriber = EXCLUDED.subscriber,
       status = EXCLUDED.status,
       started_at = EXCLUDED.started_at,
       expires_at = EXCLUDED.expires_at,
       period = EXCLUDED.period,
       pay_token = EXCLUDED.pay_token,
       amount_wei = EXCLUDED.amount_wei,
       plan_id = EXCLUDED.plan_id,
       funds_released = EXCLUDED.funds_released,
       updated_at = NOW()`,
    [chain, subscriptionId, canonicalAgentId, subscriber, dbStatus, Number(startDate), Number(nextBillingDate), period, paymentToken, totalPaid.toString(), Number(planId), true]
  )
  return true
}

/**
 * Backfill chain_subscriptions from SubscriptionCreated history (runs once on boot).
 *
 * ⚠️ 必须分块：Keel 上游（publicnode）对单次 `eth_getLogs` 的区块跨度有上限，
 * 一次性从 `subscriptionsSyncFromBlock` 扫到链头会被拒（`limit exceeded`）；
 * 旧实现用 `.catch(() => [])` 把失败吞成空数组，于是「回填 0 条」且无任何日志。
 */
export async function syncSubscriptionHistory(): Promise<number> {
  // 集群下两个实例都会走 background-jobs；只让 0 号实例回填，避免双份 getLogs
  // 把 Keel provider key 打到冷却（冷却后随后的 getSubscription 会失败）。
  if (!indexerOwner()) return 0

  let total = 0
  for (const chain of MARKET_CHAINS) {
    if (!chainConfigured(chain)) continue

    const provider = chainProvider(chain)
    const contract = new ethers.Contract(CHAINS[chain].subscriptionManager, SUBSCRIPTION_DETAIL_ABI, provider)
    const fromBlock = CHAINS[chain].subscriptionsSyncFromBlock

    let head: number
    try {
      head = await provider.getBlockNumber()
    } catch (err) {
      console.error(`[agent-indexer] subscription history head failed [${chain}]:`, (err as Error).message)
      continue
    }
    const latest = Math.max(fromBlock, head - POLL_HEAD_LAG)

    const savedCursor = await readIndexerCursor(SUBSCRIPTION_HISTORY_CURSOR, chain)
    const startBlock = savedCursor !== null ? Math.max(savedCursor + 1, fromBlock) : fromBlock
    if (startBlock > latest) {
      console.log(`[agent-indexer] Subscription history sync [${chain}]: up to date at block ${savedCursor}`)
      continue
    }

    const logs: ethers.EventLog[] = []
    let scannedTo = startBlock - 1
    let failedAt: number | null = null
    for (let from = startBlock; from <= latest; from += POLL_CHUNK_BLOCKS) {
      const to = Math.min(from + POLL_CHUNK_BLOCKS - 1, latest)
      let chunk: ethers.Log[]
      try {
        chunk = await fetchLogsAdaptive(chain, from, to, (a, b) =>
          contract.queryFilter(contract.filters.SubscriptionCreated(), a, b) as Promise<ethers.Log[]>
        )
      } catch (err) {
        failedAt = from
        console.warn(
          `[agent-indexer] subscription history paused [${chain}] at ${from}: ${(err as Error).message.slice(0, 200)}`
        )
        break
      }
      logs.push(...(chunk as ethers.EventLog[]))
      scannedTo = to
      // 持久化游标：后续启动只补新区块，避免每次重启重扫部署以来的全部历史。
      await writeIndexerCursor(SUBSCRIPTION_HISTORY_CURSOR, chain, to)
      await new Promise((r) => setTimeout(r, HISTORY_BACKFILL_DELAY_MS))
    }
    if (logs.length === 0) {
      console.log(
        `[agent-indexer] Subscription history sync [${chain}]: 0 logs (scanned ${startBlock}-${scannedTo}` +
          `${failedAt !== null ? `, paused at ${failedAt}` : ''})`
      )
      continue
    }

    const results = await Promise.allSettled(
      logs.map((log) => fetchAndUpsertSubscription(Number(log.args.subscriptionId), contract, chain))
    )
    const ok = results.filter(r => r.status === 'fulfilled' && r.value).length
    results
      .filter((r): r is PromiseRejectedResult => r.status === 'rejected')
      .slice(0, 3)
      .forEach((r) => console.warn(`[agent-indexer] subscription upsert failed [${chain}]: ${String(r.reason).slice(0, 200)}`))
    total += ok
    console.log(
      `[agent-indexer] Subscription history sync [${chain}]: ${ok}/${logs.length} (scanned ${startBlock}-${scannedTo}` +
        `${failedAt !== null ? `, paused at ${failedAt}` : ''})`
    )
  }
  return total
}

/** Watch SubscriptionManager lifecycle events on all market chains → keep chain_subscriptions fresh. */
export function startSubscriptionSyncWatchers(): void {
  if (!indexerOwner()) return
  for (const chain of MARKET_CHAINS) {
    if (!chainConfigured(chain)) {
      console.warn(`[agent-indexer] ${chain} not configured yet — subscription watcher skipped`)
      continue
    }

    const provider = chainProvider(chain)
    const contract = new ethers.Contract(CHAINS[chain].subscriptionManager, SUBSCRIPTION_DETAIL_ABI, provider)

    // Fresh subscribe / renewal → full detail read (reflects status at read time).
    const resync = (subscriptionId: number) => {
      fetchAndUpsertSubscription(subscriptionId, contract, chain).then(ok => {
        if (!ok) console.warn(`[agent-indexer] subscription sync returned nothing for #${subscriptionId} on ${chain}`)
      }).catch(err =>
        console.error(`[agent-indexer] subscription sync failed for #${subscriptionId} on ${chain}:`, err.message)
      )
    }

    // 三种生命周期事件合并为一次 eth_getLogs（OR topics），每链每轮只发一次请求。
    startLogPoller({
      label: `subscriptions [${chain}]`,
      chain,
      provider,
      contract,
      filter: [
        contract.filters.SubscriptionCreated(),
        contract.filters.SubscriptionRenewed(),
        contract.filters.SubscriptionCancelled(),
      ],
      onLog: (log) => resync(Number(log.args.subscriptionId)),
    })

    console.log(`[agent-indexer] Subscription sync watcher started for ${chain}`)
  }
}
