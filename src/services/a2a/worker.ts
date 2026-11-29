// ---------------------------------------------------------------------------
// Actora Gateway — A2A Task Worker (v2 — ReAct AgentLoop + Multi-Agent Orchestration)
// ---------------------------------------------------------------------------
// Background service that:
//   1. Polls 内部测试链 A2A contract for pending tasks (status=Created/Accepted)
//   2. Runs ReAct-style AgentLoop with A2A tools for each task
//   3. LLM can autonomously delegate sub-tasks to other agents
//   4. Sub-tasks are processed inline and results fed back to the parent LLM
//
// Layering (2026-08-08): the worker NEVER writes to the chain. Top-level
// on-chain tasks are created by the USER's own wallet (they pay the gas and
// become the on-chain client). Sub-delegations inside the ReAct loop follow
// the layering default — off-chain, processed inline with a local pseudo
// taskId — so the platform pays no gas and the user is not asked to sign
// autonomously-decided sub-tasks.
// ---------------------------------------------------------------------------

import { getPool } from '../../lib/db'
import { config } from '../../config'
import { isPrimaryInstance } from '../../lib/instance'
import { getA2AReadonly, A2A_STATUS_INDEX } from './a2a-reader'
import { discoverPollTargets } from './discovery'
import { expireAwaitingPaymentTasks } from './expiry'
import { processTask } from './process-task'
import { getTotalOrchestrated } from './tool-exec'
import {
  A2A_CHAIN,
  POLL_INTERVAL_MS,
  MAX_BATCH_SIZE,
  processingSet,
} from './constants'
import type { AgentInfo, A2ATaskOnChain } from './constants'

// ── Worker State ───────────────────────────────────────────────────────────

let pollingTimer: ReturnType<typeof setInterval> | null = null
let isRunning = false

// ── Public API ─────────────────────────────────────────────────────────────

export function startA2AWorker(): void {
  if (pollingTimer) return
  // P0-1：pm2 cluster 下只有 0 号实例轮询，避免 N 份重复读链 / 争抢同一游标。
  if (!config.a2aWorkerEnabled) {
    console.log('[A2A Worker] disabled (A2A_WORKER_ENABLED=false)')
    return
  }
  if (!isPrimaryInstance()) {
    console.log(`[A2A Worker] skipped on this worker (NODE_APP_INSTANCE=${process.env.NODE_APP_INSTANCE})`)
    return
  }
  console.log(
    '[A2A Worker v2] Starting ReAct AgentLoop mode, poll:', POLL_INTERVAL_MS / 1000, 's',
    'discovery:', config.a2aDiscoveryMode,
  )
  pollingTimer = setInterval(pollAndProcess, POLL_INTERVAL_MS)
  setTimeout(pollAndProcess, 5_000)
}

export function stopA2AWorker(): void {
  if (pollingTimer) { clearInterval(pollingTimer); pollingTimer = null; console.log('[A2A Worker] Stopped') }
}

export function getWorkerStatus(): { running: boolean; processingSetSize: number; totalOrchestrated: number } {
  return { running: pollingTimer !== null, processingSetSize: processingSet.size, totalOrchestrated: getTotalOrchestrated() }
}

// ── Core Logic ─────────────────────────────────────────────────────────────

export async function pollAndProcess(): Promise<void> {
  if (isRunning) { console.log('[A2A Worker] Previous poll still running, skipping'); return }
  isRunning = true
  try {
    const a2a = getA2AReadonly()
    const pool = getPool()
    // 仅处理 BSC 链上 agent（A2A 委派经 BSC A2AProtocol 合约上链，
    // 其他链 agent 的 ID 与 BSC 冲突，混入会串链）。
    // 这张全表只用于「委派候选」与名字/owner 解析（纯 DB，不产生链读）。
    const { rows: agents } = await pool.query(
      `SELECT id, name, owner, description FROM agents WHERE chain = $1 ORDER BY id`,
      [A2A_CHAIN],
    )
    if (agents.length === 0) return

    // P0-2：只有「可能有待办」的 agent 才读链。legacy 模式保留旧的全表遍历（回滚用）。
    const targets = config.a2aDiscoveryMode === 'legacy'
      ? (agents as AgentInfo[])
      : await discoverPollTargets(pool, agents as AgentInfo[])

    let processedCount = 0
    for (const agent of targets) {
      if (processedCount >= MAX_BATCH_SIZE) break
      const agentId = agent.id as number
      const agentName = agent.name as string
      const agentOwner = (agent.owner as string || '').toLowerCase()
      let tenantId: string | null = null
      if (agentOwner) {
        const { rows: tenants } = await pool.query(`SELECT id FROM tenants WHERE LOWER(wallet_address) = $1`, [agentOwner])
        tenantId = tenants[0]?.id || null
      }

      const { rows: existingResults } = await pool.query(
        `SELECT task_id FROM a2a_task_results WHERE agent_id = $1 AND status IN (2, 4)`, [agentId]
      )
      const completedOrAwaitingIds = new Set(existingResults.map((r: any) => r.task_id))

      try {
        const tasks = await a2a.getAgentTasks(agentId)
        for (const task of tasks) {
          if (processedCount >= MAX_BATCH_SIZE) break
          const taskId = task.taskId
          if (task.status === 'in_progress' || task.status === 'completed' || task.status === 'failed'
            || completedOrAwaitingIds.has(taskId) || processingSet.has(taskId)) continue

          const onChainTask: A2ATaskOnChain = {
            taskId,
            agentId: task.targetAgentId,
            taskType: task.taskType,
            inputData: task.input,
            outputData: task.result ?? '',
            status: A2A_STATUS_INDEX[task.status] ?? 0,
            clientAddress: task.creator,
            createdAt: task.createdAt,
          }

          processingSet.add(taskId); processedCount++
          console.log(`[A2A Worker] Task #${taskId} → Agent #${agentId} (${agentName})`)

          processTask(pool, onChainTask, { id: agentId, name: agentName, owner: agentOwner, description: agent.description as string }, tenantId, agents as AgentInfo[], 0)
            .catch(err => console.error(`[A2A Worker] Task #${taskId} failed:`, err.message))
            .finally(() => processingSet.delete(taskId))
        }
      } catch (err: any) {
        if (!err.message?.includes('TaskNotFound') && !err.message?.includes('revert')) {
          console.warn(`[A2A Worker] Error for agent #${agentId}:`, err.message?.slice(0, 100))
        }
      }
    }
    if (processedCount > 0) console.log(`[A2A Worker] Queued ${processedCount} task(s)`)

    await expireAwaitingPaymentTasks(pool)
  } catch (err: any) { console.error('[A2A Worker] Poll error:', err.message) }
  finally { isRunning = false }
}
