// ---------------------------------------------------------------------------
// Actora Gateway — A2A Task Worker 共享常量与类型
// ---------------------------------------------------------------------------

import { createPublicClient, parseAbiItem } from 'viem'
import type { PublicClient } from 'viem'
import { rpcTransport } from '../chain-config'

/**
 * A2A 当前仅支持 BSC：A2AProtocol 合约部署在 BSC，agent ID 也按 BSC 索引。
 * 因此 worker 只索引 BSC agent、回执固定写 BSC。
 * 若将来支持多链 A2A，需从 task 派生链（A2ATaskOnChain 目前没有 chain 字段）。
 */
export const A2A_CHAIN = 'bsc' as const

/** 委派候选排序使用的信誉链（与 A2A 主链一致）。 */
export const A2A_REPUTATION_CHAIN = A2A_CHAIN

// ── Types ──────────────────────────────────────────────────────────────────

export interface A2ATaskOnChain {
  taskId: number
  agentId: number
  taskType: string
  inputData: string
  outputData: string
  status: number
  clientAddress: string
  createdAt: number
}

export interface AgentInfo {
  id: number
  name: string
  owner: string
  description: string
}

/** 任务从链上创建到此刻的耗时（ms）；时间不可解析时返回 null（回执不写延迟）。 */
export function taskElapsedMs(task: A2ATaskOnChain): number | null {
  const created = Number(task.createdAt)
  if (!Number.isFinite(created) || created <= 0) return null
  const ms = Date.now() - created * 1000
  return ms >= 0 ? ms : null
}

// ── Worker State ───────────────────────────────────────────────────────────

/**
 * 轮询间隔（RPC 降载）：默认 60s，env `A2A_POLL_INTERVAL_MS` 可配，
 * 超出 [60s, 120s] 时按边界收敛 —— 低于 60s 会明显加剧 `eth_blockNumber`
 * 与日志扫描的 RPC 消耗（曾硬化成上游 429），高于 120s 会让任务受理延迟过长。
 */
export const A2A_POLL_INTERVAL_MIN_MS = 60_000
export const A2A_POLL_INTERVAL_MAX_MS = 120_000
export const A2A_POLL_INTERVAL_DEFAULT_MS = 60_000

/** 解析并收敛 A2A 轮询间隔；非法/缺省 → 默认 60s。导出仅为单测。 */
export function resolveA2APollIntervalMs(raw: string | undefined = process.env.A2A_POLL_INTERVAL_MS): number {
  const n = Number(raw)
  if (raw === undefined || raw.trim() === '' || !Number.isFinite(n) || n <= 0) {
    return A2A_POLL_INTERVAL_DEFAULT_MS
  }
  return Math.min(A2A_POLL_INTERVAL_MAX_MS, Math.max(A2A_POLL_INTERVAL_MIN_MS, Math.trunc(n)))
}

export const POLL_INTERVAL_MS = resolveA2APollIntervalMs()
export const MAX_BATCH_SIZE = 3            // Reduced since each task may spawn sub-tasks
export const MAX_DEPTH = 3                 // Max delegation depth
export const MAX_REACT_ITERATIONS = 5      // Max LLM tool-call rounds per task
export const processingSet = new Set<number>()

// ── Task discovery (P0-2) ──────────────────────────────────────────────────
// 链上任务由用户钱包创建，DB 不是唯一真相。因此每轮只合并两条**低成本**来源：
//   1. DB 里仍有非终态任务的 agent（processTask 已登记，或 awaiting_payment 待恢复）；
//   2. 自持久化游标以来新增的 `TaskCreated` 事件涉及的 agent（每轮 1 次 getLogs）。
// 两者都为空 → 本轮不调用任何 `getAgentTasks`（eth_call），空转读链降为 0。
// 只有「被判定可能有待办」的 agent 才读链，再按 MAX_BATCH_SIZE 限制处理量。
export const A2A_TASK_CURSOR = 'a2a-task-created'
/** 非终态：0=pending、1=processing、4=awaiting_payment（2=completed / 3=failed 为终态）。 */
export const A2A_PENDING_STATUSES = [0, 1, 4]
/** 单轮最多读几个 agent（= 最坏情况下每轮 eth_call 次数上限）。 */
export const MAX_READ_AGENTS = 10
/** 日志扫描留出的链头滞后，避免负载均衡节点链头不一致。 */
export const A2A_HEAD_LAG = 2

export const TASK_CREATED_EVENT = parseAbiItem(
  'event TaskCreated(uint256 indexed taskId, uint256 indexed agentId, address indexed clientAddress, string taskType, uint256 status)',
)

let a2aLogsClient: PublicClient | null = null

/** 只读日志客户端（与 getAgentTasks 共用 rpcTransport：带 Keel 鉴权头）。 */
export function a2aLogsPublicClient(): PublicClient {
  if (!a2aLogsClient) a2aLogsClient = createPublicClient({ transport: rpcTransport(A2A_CHAIN) })
  return a2aLogsClient
}
