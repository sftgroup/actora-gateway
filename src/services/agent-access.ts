// ---------------------------------------------------------------------------
// Actora Gateway — Agent access control (chat & orchestration boundary)
// ---------------------------------------------------------------------------
// Unified "who may interact with an agent" check:
//   - 平台侧发放的调用权（entitlements：中心化套餐 / 按次凭证 / 免费额度），OR
//   - the caller owns the agent (on-chain IdentityRegistry owner), OR
//   - the caller has subscription access (chain OR fiat/x402)
// Used by the conversation path (/agent/runs, sessions/tasks) and the
// multi-agent orchestrator (a2a-worker) so a user can only chat with — or
// have the main agent delegate to — agents they are entitled to use.
// ---------------------------------------------------------------------------

import type { ChainKey } from './chain-config'
import { CHAINS, isCanonicalIdentity } from './chain-config'
import { hasSubscriptionAccess } from './subscription-access'
import { chainDataReader, log } from './chain-data-reader'
import { getPool } from '../lib/db'
import { entitlementPort, type AgentAccessPort } from '../shared/contracts'

// ── Short-TTL cache (avoid per-message on-chain round-trips) ───────────────
const ACCESS_TTL_MS = 30_000
const accessCache = new Map<string, { ok: boolean; ts: number }>()

function accessKey(subscriber: string, agentId: number, chain: ChainKey): string {
  return `${chain}:${subscriber.toLowerCase()}:${agentId}`
}

// ── 缺省链解析（多链） ─────────────────────────────────────────────────────
// 对话 / A2A 调用方只知道 agentId，拿不到链。历史实现把缺省链写死单条内部链，
// BSC / Base 的 agent 因而被判成「无归属、无订阅」而 403（以及详情 404）。
// 但也不能简单按固定优先序取第一条：central / bsc / ethereum / base 各自独立
// 编号，同一数字 ID 可同时存在于多条链，优先序会静默取到别的链的同名 agent。
// 做法：列出该 agentId 存在的全部候选链（按 CHAIN_PRIORITY 排序），逐链判定
// 调用方是否有权，返回第一条放行的链；都不放行时返回首条候选链（保持旧行为）。
const CHAIN_PRIORITY = ['central', 'bsc', 'ethereum', 'base']
const CHAIN_TTL_MS = 60_000
const chainsCache = new Map<number, { chains: ChainKey[]; ts: number }>()

/** 一次访问判定的结果：判定所用链 + 是否放行。 */
export interface AgentAccessResolution {
  /** 放行时为其链；未放行时为优先序首条候选链（供取上下文时保持一致）。 */
  chain: ChainKey
  /** 调用方在该链上是否拥有 / 已订阅该 agent。 */
  granted: boolean
}

/** agentId 存在的候选链（按 CHAIN_PRIORITY 排序）；解析不到时回退 ['bsc']。 */
async function resolveAgentChains(agentId: number): Promise<ChainKey[]> {
  // 中心化 agent（负 ID）没有链上 token：归属在 agents 表、订阅走 fiat，链参数不参与判定。
  if (agentId < 0) return ['bsc']

  const cached = chainsCache.get(agentId)
  if (cached && Date.now() - cached.ts < CHAIN_TTL_MS) return cached.chains

  let chains: ChainKey[] = ['bsc']
  try {
    const { rows } = await getPool().query(
      `SELECT chain FROM agents WHERE id = $1
       GROUP BY chain
       ORDER BY array_position($2::text[], chain) NULLS LAST, chain`,
      [agentId, CHAIN_PRIORITY]
    )
    const found = rows
      .map((r) => r.chain)
      .filter((c): c is ChainKey => typeof c === 'string' && c in CHAINS)
    if (found.length > 0) chains = found
  } catch (err) {
    log.warn(`resolveAgentChains failed (agentId=${agentId}): ${(err as Error).message}`)
  }
  chainsCache.set(agentId, { chains, ts: Date.now() })
  return chains
}

// ── 归属判定：DB 优先，链上枚举仅用于 legacy ──────────────────────────────
// canonical 实现下 `getAgentsByOwner` 需全量扫 Transfer 日志（共享单例 38 万+ agent），
// 因此 canonical 链一律以 `agents` 表（索引器已写入 owner）为准；legacy 链保留链上兜底。
/** 某地址在指定链上拥有的 agentId（DB 优先；legacy 链再并上链上枚举结果）。 */
export async function listOwnedAgentIds(chain: ChainKey, owner: string): Promise<number[]> {
  const ids = new Set<number>()
  try {
    const { rows } = await getPool().query(
      `SELECT id FROM agents WHERE chain = $1 AND LOWER(owner) = $2`,
      [chain, owner.toLowerCase()]
    )
    for (const r of rows) {
      const id = Number(r.id)
      if (Number.isInteger(id)) ids.add(id)
    }
  } catch (err) {
    log.warn(`listOwnedAgentIds db failed (chain=${chain}): ${(err as Error).message}`)
  }
  if (!isCanonicalIdentity(chain)) {
    try {
      for (const id of await chainDataReader.getAgentsByOwner(chain, owner as `0x${string}`)) ids.add(id)
    } catch (err) {
      log.warn(`listOwnedAgentIds chain failed (chain=${chain}): ${(err as Error).message}`)
    }
  }
  return [...ids].sort((a, b) => a - b)
}

/**
 * Whether a caller may interact with an agent **on one given chain**:
 * they own it OR they have subscription access (chain OR fiat/x402).
 * Results are cached for 30s.
 */
async function hasAccess(sub: string, agentId: number, chain: ChainKey): Promise<boolean> {
  const key = accessKey(sub, agentId, chain)
  const cached = accessCache.get(key)
  if (cached && Date.now() - cached.ts < ACCESS_TTL_MS) return cached.ok

  let ok = false
  try {
    // 0. 平台侧发放的调用权（迁移 061）。中心化 agent 的授权行 chain 固定
    //    为 'central'（负 ID 无链上 token，候选链解析恒为 bsc）。
    ok = await entitlementPort().hasActive(sub, agentId, agentId < 0 ? 'central' : chain)
    // 1. Owned by the caller (canonical 走 DB；legacy 走链上枚举)
    if (agentId >= 0) {
      const owned = await listOwnedAgentIds(chain, sub)
      if (owned.includes(agentId)) ok = true
    }
    // 1b. Centralized agent — ownership lives in the agents table (no chain token).
    if (!ok && agentId < 0) {
      const { rows } = await getPool().query(
        `SELECT 1 FROM agents WHERE id = $1 AND LOWER(owner) = $2 AND is_active`,
        [agentId, sub]
      )
      ok = rows.length > 0
    }
    // 2. Subscribed (chain OR fiat/x402 — fiat_subscriptions covers central plans)
    if (!ok) ok = await hasSubscriptionAccess(sub, agentId, chain)
  } catch (err) {
    log.warn(`hasAccess failed: ${(err as Error).message}`)
  }

  accessCache.set(key, { ok, ts: Date.now() })
  return ok
}

/**
 * 解析「该用哪条链」并判定访问权（多链）。
 * - 显式传 `chain` ⇒ 只判该链；
 * - 缺省 ⇒ 按 agents 表候选链逐链判定，返回**第一条放行**的链（同 ID 跨链冲突时
 *   不会取到调用方无权的那条链）；都不放行时返回首条候选链。
 * 调用方拿到 `chain` 后应把它一并下传给取上下文的路径，保证判权与取上下文同链。
 */
export async function resolveAgentAccess(
  subscriber: string,
  agentId: number,
  chain?: ChainKey,
): Promise<AgentAccessResolution> {
  const candidates = chain ? [chain] : await resolveAgentChains(agentId)

  const sub = (subscriber || '').toLowerCase()
  if (!sub || sub === 'unknown') return { chain: candidates[0], granted: false }

  for (const c of candidates) {
    if (await hasAccess(sub, agentId, c)) return { chain: c, granted: true }
  }
  return { chain: candidates[0], granted: false }
}

/**
 * Whether a caller may interact with an agent: they own it OR they have
 * subscription access (chain OR fiat/x402). Results are cached for 30s.
 * `chain` 缺省时按 agents 表候选链解析（多链），拿不到则回退 内部测试链。
 */
export async function canAccessAgent(
  subscriber: string,
  agentId: number,
  chain?: ChainKey,
): Promise<boolean> {
  return (await resolveAgentAccess(subscriber, agentId, chain)).granted
}

/**
 * 跨域端口实现（G2 → G4）：只做转调，30s 缓存与判定逻辑全在 canAccessAgent 内。
 * 契约层用 string，这里按内部 ChainKey 收窄；G2 自身调用方继续直接调用原函数。
 */
export const agentAccessPort: AgentAccessPort = {
  canAccess: (subscriber, agentId, chain) => canAccessAgent(subscriber, agentId, chain as ChainKey | undefined),
  resolve: (subscriber, agentId, chain) => resolveAgentAccess(subscriber, agentId, chain as ChainKey | undefined),
  filterAccessible: (subscriber, candidates, chain) =>
    filterAccessibleAgents(subscriber, candidates, chain as ChainKey | undefined),
}

// 已下沉到 shared/access-subject.ts（P3-2a 序 3）；保留 re-export 壳永久不删，
// 供 G2 自有路由（agent-payload-keys / internal-agent-access）从旧路径取，
// 不计跨域边。G3 路由（chat-tasks / agent-runs）在 2a 序 4 改为直接引 shared。
export { resolveAccessSubject } from '../shared/access-subject'

/**
 * Filter candidate agents down to those the caller may interact with
 * (owned or subscribed). Used by the orchestrator's `actora_list_agents`
 * tool and the A2A page agent selector.
 * `chain` 缺省时不预设链：逐候选按所属链判定（多链），仅当显式传 chain 时
 * 才走「单链一次读回全部归属 ID」的快路径。
 */
export async function filterAccessibleAgents<T extends { id: number; owner?: string | null }>(
  subscriber: string,
  candidates: T[],
  chain?: ChainKey,
): Promise<T[]> {
  const sub = (subscriber || '').toLowerCase()
  if (!sub || sub === 'unknown') return []

  // Fast path: DB-owned IDs in one query（canonical）/ on-chain enumeration（legacy）
  let owned = new Set<number>()
  if (chain) {
    try {
      owned = new Set(await listOwnedAgentIds(chain, sub))
    } catch {
      // fall through to per-agent checks below
    }
  }

  const out: T[] = []
  for (const a of candidates) {
    if (owned.has(a.id)) { out.push(a); continue }
    if (a.owner && a.owner.toLowerCase() === sub) { out.push(a); continue }
    if (await canAccessAgent(sub, a.id, chain)) out.push(a)
  }
  return out
}
