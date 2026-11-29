// ---------------------------------------------------------------------------
// Actora Gateway — A2A Worker 任务发现（P0-2 降载）
// ---------------------------------------------------------------------------
// 每轮只合并两条低成本来源：DB 非终态任务涉及的 agent ∪ 新增 TaskCreated
// 事件涉及的 agent，收敛成有序、去重、有上限的读链目标。
// ---------------------------------------------------------------------------

import type { Address } from 'viem'
import { config } from '../../config'
import { getPool } from '../../lib/db'
import { readIndexerCursor, advanceIndexerCursor } from '../../shared/indexer-cursor'
import { getSharedBlockNumber } from '../block-head-cache'
import {
  A2A_CHAIN,
  A2A_TASK_CURSOR,
  A2A_PENDING_STATUSES,
  A2A_HEAD_LAG,
  MAX_READ_AGENTS,
  TASK_CREATED_EVENT,
  a2aLogsPublicClient,
} from './constants'
import type { AgentInfo } from './constants'

/** DB 侧待办来源：仍有非终态任务的 agent。纯 DB 查询，不产生链读。 */
export async function loadPendingTaskAgentIds(pool: ReturnType<typeof getPool>): Promise<number[]> {
  const { rows } = await pool.query(
    `SELECT DISTINCT agent_id FROM a2a_task_results WHERE status = ANY($1::int[])`,
    [A2A_PENDING_STATUSES],
  )
  return rows
    .map((r: { agent_id: unknown }) => Number(r.agent_id))
    .filter((id: number) => Number.isSafeInteger(id) && id > 0)
}

/**
 * 链侧待办来源：增量扫描 A2AProtocol `TaskCreated`，返回涉及到的 agentId。
 * 游标落 `indexer_cursors`，重启后从上次扫到的块续扫；失败时游标不前进（下轮重试）。
 */
export async function readNewTaskAgentIds(): Promise<number[]> {
  const client = a2aLogsPublicClient()
  // 与 g5 reputation-indexer 共享短缓存，避免两进程重复打 eth_blockNumber 配额。
  const head = await getSharedBlockNumber(A2A_CHAIN, async () => Number(await client.getBlockNumber()))
  const safeHead = head - A2A_HEAD_LAG
  if (safeHead <= 0) return []

  const stored = await readIndexerCursor(A2A_TASK_CURSOR, A2A_CHAIN)
  // 首次运行（无游标）只回看 A2A_TASK_LOOKBACK_BLOCKS：覆盖部署瞬间仍在等待处理的
  // 存量任务，又不会从创世块开始扫（A2A 合约地址上的日志量极小，但跨度要可控）。
  const from = stored === null
    ? Math.max(0, safeHead - Math.max(0, config.a2aTaskLookbackBlocks))
    : Number(stored) + 1
  if (from > safeHead) return []

  const to = Math.min(from + Math.max(1, config.a2aTaskScanBlocks) - 1, safeHead)
  const logs = await client.getLogs({
    address: config.a2aProtocolBsc as Address,
    event: TASK_CREATED_EVENT,
    fromBlock: BigInt(from),
    toBlock: BigInt(to),
  })

  const agentIds = new Set<number>()
  for (const entry of logs) {
    const agentId = Number((entry as { args?: { agentId?: bigint } }).args?.agentId)
    if (Number.isSafeInteger(agentId) && agentId > 0) agentIds.add(agentId)
  }

  await advanceIndexerCursor(A2A_TASK_CURSOR, A2A_CHAIN, to)
  return [...agentIds]
}

/**
 * 纯函数：把「DB 待办 agent ∪ 新增 TaskCreated 涉及 agent」收敛成有序、去重、
 * 有上限的读链目标。导出仅为单测（不读链、不查库）。
 */
export function selectPollTargets(
  allAgents: AgentInfo[],
  dbAgentIds: number[],
  chainAgentIds: number[],
): AgentInfo[] {
  const byId = new Map(allAgents.map((a) => [a.id, a]))
  return [...new Set([...dbAgentIds, ...chainAgentIds])]
    .map((id) => byId.get(id))
    .filter((a): a is AgentInfo => Boolean(a))
    .slice(0, MAX_READ_AGENTS)
}

/**
 * 本轮实际要读链的 agent 集合（取 DB 待办 ∪ 新增 TaskCreated 的 agent）。
 * 返回顺序稳定、数量上限 MAX_READ_AGENTS；空数组 = 本轮零 eth_call。
 */
export async function discoverPollTargets(
  pool: ReturnType<typeof getPool>,
  allAgents: AgentInfo[],
): Promise<AgentInfo[]> {
  const dbIds = await loadPendingTaskAgentIds(pool)
  let chainIds: number[] = []
  try {
    chainIds = await readNewTaskAgentIds()
  } catch (err) {
    // 链侧发现失败不应阻断 DB 侧待办（下一轮游标仍停在原处）。
    console.warn('[A2A Worker] TaskCreated scan failed:', (err as Error).message?.slice(0, 120))
  }
  return selectPollTargets(allAgents, dbIds, chainIds)
}
