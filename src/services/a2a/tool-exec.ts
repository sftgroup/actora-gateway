// ---------------------------------------------------------------------------
// Actora Gateway — A2A ReAct 工具执行（processTask 内部 switch）
// ---------------------------------------------------------------------------
// 所有依赖显式传入（不依赖隐式闭包），便于单测与复用。
// ---------------------------------------------------------------------------

import { getPool } from '../../lib/db'
import { agentAccessPort, delegationAccessPort } from '../../shared/contracts'
import { a2aTaskRef } from '../../shared/a2a-ref'
import { rankAccessibleAgents } from './ranking'
import type { AgentInfo, A2ATaskOnChain } from './constants'

type Pool = ReturnType<typeof getPool>

export type ProcessTaskFn = (
  pool: Pool,
  task: A2ATaskOnChain,
  agent: AgentInfo,
  tenantId: string | null,
  allAgents: AgentInfo[],
  depth: number,
  rootTaskId?: number,
) => Promise<string>

export interface ToolExecContext {
  pool: Pool
  task: A2ATaskOnChain
  allAgents: AgentInfo[]
  tenantId: string | null
  depth: number
  rootTaskId?: number
  indent: string
  toolName: string
  args: Record<string, unknown>
  /** 子委派递归处理入口（由 processTask 注入，避免模块循环依赖）。 */
  processTask: ProcessTaskFn
}

export interface ToolExecResult {
  toolResult: string
  subTaskResult?: { taskId: number; agentName: string; output: string }
}

// Worker State（仅工具执行侧使用）
let totalOrchestrated = 0           // Counter for multi-agent orchestrations
let localTaskCounter = 0            // Negative pseudo ids for off-chain sub-tasks

export function getTotalOrchestrated(): number {
  return totalOrchestrated
}

export async function executeToolCall(ctx: ToolExecContext): Promise<ToolExecResult> {
  const { pool, task, allAgents, tenantId, depth, rootTaskId, indent, toolName, args, processTask } = ctx

  switch (toolName) {
    case 'actora_list_agents': {
      // Orchestration boundary: only agents the task client owns or is
      // subscribed to are listed (fiat/x402 subscriptions included).
      const accessible = await agentAccessPort().filterAccessible(task.clientAddress, allAgents)
      if (accessible.length === 0) {
        return { toolResult: 'No accessible agents. Agents you own or have an active subscription to will appear here.' }
      }
      // P4.5：候选按支付信誉排序（weight → settledCount → 原规则兜底），
      // 排序依据一并展示给 LLM，便于「可解释」地选择目标 agent。
      const ranked = await rankAccessibleAgents(accessible)
      const list = ranked
        .map(
          (r) =>
            `#${r.agent.id} "${r.agent.name}" — ${r.agent.description || '(no description)'} ` +
            `[reputation: weight=${r.weight}, settled=${r.settledCount}, score=${r.score}]`,
        )
        .join('\n')
      return { toolResult: `Accessible agents (yours or subscribed), sorted by payment reputation:\n${list}` }
    }

    case 'actora_a2a_create_task': {
      const targetId = Number(args.targetAgentId)
      const subTaskType = String(args.taskType || 'analyze')
      const subInput = String(args.inputData || '')

      if (!targetId || isNaN(targetId)) {
        return { toolResult: 'Error: targetAgentId is required' }
      }

      const targetAgent = allAgents.find(a => a.id === targetId)
      const targetName = targetAgent?.name || `Agent #${targetId}`
      const refId = a2aTaskRef(rootTaskId ?? task.taskId)

      // Access boundary (R19.7): the task client may delegate to agents
      // they own or have an active subscription to. 未订阅 → 直接失败
      // （按次自动代扣已随 AA 下线）。
      const { allowed, reason } = await delegationAccessPort().resolvePayer(task.clientAddress, targetId, refId)
      if (!allowed) {
        return { toolResult: `Error: no access to Agent #${targetId} "${targetName}". ${reason ?? 'Only agents you own or have an active subscription to can be delegated to.'}` }
      }

      // Sub-tasks follow the layering default (off-chain): the user only
      // signed the top-level on-chain task, so sub-delegations run inline
      // through the conversation channel — no on-chain write, no platform
      // gas. A local negative pseudo taskId keeps the DB result record
      // stable without colliding with real on-chain task ids.
      localTaskCounter -= 1
      const subTaskId = localTaskCounter

      console.log(`${indent}[A2A] → Delegated to ${targetName} (#${targetId}), sub-task: #${subTaskId}`)
      totalOrchestrated++

      // Process sub-task recursively inline
      const subOutput = await processTask(
        pool,
        {
          taskId: subTaskId, agentId: targetId, taskType: subTaskType,
          inputData: subInput, outputData: '', status: 0,
          clientAddress: task.clientAddress, createdAt: Math.floor(Date.now() / 1000),
        },
        targetAgent || { id: targetId, name: targetName, owner: '', description: '' },
        tenantId,
        allAgents,
        depth + 1,
        rootTaskId ?? task.taskId,
      )

      return {
        toolResult: `Sub-task #${subTaskId} completed by ${targetName}.\nResult: ${subOutput.slice(0, 2000)}`,
        subTaskResult: { taskId: subTaskId, agentName: targetName, output: subOutput },
      }
    }

    case 'actora_a2a_get_task': {
      const queryId = Number(args.taskId)
      if (!queryId || isNaN(queryId)) return { toolResult: 'Error: taskId required' }
      try {
        const { rows } = await pool.query(
          `SELECT task_id, agent_id, task_type, input_data, output_data, status, error_message
           FROM a2a_task_results WHERE task_id = $1`, [queryId]
        )
        if (rows.length === 0) return { toolResult: `Task #${queryId} not found` }
        const r = rows[0]
        return {
          toolResult: JSON.stringify({
            taskId: r.task_id, agentId: r.agent_id, taskType: r.task_type,
            status: r.status === 2 ? 'completed' : r.status === 3 ? 'failed' : r.status === 1 ? 'processing' : 'pending',
            outputData: r.output_data ?? '', errorMessage: r.error_message ?? '',
          }),
        }
      } catch { return { toolResult: `Task #${queryId} not found` } }
    }

    default:
      return { toolResult: `Unknown tool: ${toolName}` }
  }
}
