// ---------------------------------------------------------------------------
// Actora Gateway — A2A ReAct AgentLoop 任务处理主循环
// ---------------------------------------------------------------------------
// Agent A's task → LLM(Agent A) analyzes
//   → LLM decides: "I need Agent B for auditing"
//   → calls actora_a2a_create_task(Agent B, "audit", ...)
//   → Worker processes Agent B's task inline (off-chain)
//   → Agent B's result fed back to Agent A's LLM
//   → Agent A's LLM aggregates all results → final output
// ---------------------------------------------------------------------------

import { getPool } from '../../lib/db'
import { a2aPaymentLogPort, delegationAccessPort, receiptsPort } from '../../shared/contracts'
import { emitA2ATaskEvent } from '../a2a-events'
import { resolveLLMConfig, callLLMWithTools } from './llm'
import { buildOrchestrationSystemPrompt, buildOrchestrationUserPrompt } from './prompts'
import { A2A_TOOLS } from './tools'
import { executeToolCall } from './tool-exec'
import { A2A_CHAIN, MAX_DEPTH, MAX_REACT_ITERATIONS, taskElapsedMs } from './constants'
import type { AgentInfo, A2ATaskOnChain } from './constants'

export async function processTask(
  pool: ReturnType<typeof getPool>,
  task: A2ATaskOnChain,
  agent: AgentInfo,
  tenantId: string | null,
  allAgents: AgentInfo[],
  depth: number,
  rootTaskId?: number,
): Promise<string> {
  const indent = '  '.repeat(depth)
  const taskId = task.taskId

  if (depth >= MAX_DEPTH) {
    console.log(`${indent}[A2A] Max depth reached for task #${taskId}, processing directly`)
  }

  await pool.query(
    `INSERT INTO a2a_task_results (task_id, agent_id, task_type, input_data, tenant_id, status, created_at)
     VALUES ($1, $2, $3, $4, $5, 1, NOW())
     ON CONFLICT (task_id) DO UPDATE SET status = 1`,
    [taskId, task.agentId, task.taskType, task.inputData, tenantId]
  )

  try {
    // ── 顶层 on-chain 任务门禁（2026-08-26）────────────────────────────────
    // 与子委派同源（delegation-payment 编排）：拥有/订阅 → 放行；未订阅 →
    // x402 按次扣费 / Session Key 自动代付；全部失败 → AwaitingPaymentError
    // 挂起 awaiting_payment。此前顶层任务无门禁，任何钱包可 createTask 免费调用
    // 任意 agent。子任务已在其入口（actora_a2a_create_task）门禁，此处仅 depth=0。
    if (depth === 0) {
      await delegationAccessPort().assertTopLevel(task.clientAddress, task.agentId, taskId)
    }

    const llmConfig = await resolveLLMConfig(pool, tenantId)
    if (!llmConfig) throw new Error('No LLM API key available')

    console.log(`${indent}[A2A] ReAct loop for task #${taskId} (Agent: ${agent.name}, depth: ${depth})`)

    // ── ReAct AgentLoop ─────────────────────────────────────────────────
    const messages: { role: string; content: string | null; tool_calls?: any[]; tool_call_id?: string }[] = [
      {
        role: 'system',
        content: buildOrchestrationSystemPrompt(agent, allAgents),
      },
      {
        role: 'user',
        content: buildOrchestrationUserPrompt(task),
      },
    ]

    let finalContent = ''
    let totalTokens = 0
    const subTaskResults: { taskId: number; agentName: string; output: string }[] = []

    for (let iter = 0; iter < MAX_REACT_ITERATIONS; iter++) {
      const response = await callLLMWithTools(llmConfig, messages, A2A_TOOLS)
      totalTokens += response.tokens
      const choice = response.choices[0]
      const msg = choice.message

      // If no tool calls, we have the final answer
      if (!msg.tool_calls || msg.tool_calls.length === 0) {
        finalContent = msg.content || ''
        messages.push({ role: 'assistant', content: finalContent })
        break
      }

      // Process tool calls
      messages.push({ role: 'assistant', content: msg.content || null, tool_calls: msg.tool_calls })

      for (const tc of msg.tool_calls) {
        const toolName = tc.function.name
        let args: Record<string, unknown> = {}
        try { args = JSON.parse(tc.function.arguments) } catch { /* raw string */ }

        console.log(`${indent}[A2A] LLM calls ${toolName}(${JSON.stringify(args).slice(0, 80)})`)

        const { toolResult, subTaskResult } = await executeToolCall({
          pool,
          task,
          allAgents,
          tenantId,
          depth,
          rootTaskId,
          indent,
          toolName,
          args,
          processTask,
        })
        if (subTaskResult) subTaskResults.push(subTaskResult)

        messages.push({ role: 'tool', content: toolResult, tool_call_id: tc.id })
      }
    }

    if (!finalContent && messages.length > 2) {
      // LLM used tools but didn't produce final text — get a summary
      messages.push({ role: 'user', content: 'Based on all the sub-task results above, provide your final combined output. Return ONLY the final result.' })
      const finalResp = await callLLMWithTools(llmConfig, messages, [])
      finalContent = finalResp.choices[0]?.message?.content || 'Task processed via multi-agent orchestration.'
      totalTokens += finalResp.tokens
    }

    if (!finalContent) finalContent = 'Task processed.'

    // Store result
    await pool.query(
      `UPDATE a2a_task_results SET status = 2, output_data = $2, llm_model = $3, tokens_used = $4, processed_at = NOW()
       WHERE task_id = $1`,
      [taskId, finalContent, llmConfig.model, totalTokens]
    )

    // AItrader REQ-4：completed 事件附带实际扣费明细（按 ref 从审计表查询）。
    const payments = await a2aPaymentLogPort().loadPayments(rootTaskId ?? taskId)

    emitA2ATaskEvent({ type: 'status', taskId, status: 2, outputData: finalContent, payments, ts: Date.now() })

    // 回执：仅顶层链上任务（子委派 taskId 为负），subject = 发起调用的链上地址。
    if (taskId > 0) {
      void receiptsPort().issueA2ATaskReceipt({
        chain: A2A_CHAIN,
        agentId: task.agentId,
        subject: task.clientAddress,
        status: 'ok',
        latencyMs: taskElapsedMs(task),
        taskId,
        meta: {
          taskType: task.taskType,
          tokens: totalTokens,
          orchestrated: subTaskResults.length,
          model: llmConfig.model,
        },
      }).catch(() => {})
    }

    const orchestrationNote = subTaskResults.length > 0
      ? ` (orchestrated ${subTaskResults.length} sub-task(s): ${subTaskResults.map(s => `#${s.taskId}→${s.agentName}`).join(', ')})`
      : ''
    console.log(`${indent}[A2A] Task #${taskId} done, tokens: ${totalTokens}${orchestrationNote}`)

    return finalContent
  } catch (err: any) {
    await pool.query(
      `UPDATE a2a_task_results SET status = 3, error_message = $2, processed_at = NOW() WHERE task_id = $1`,
      [taskId, err.message.slice(0, 500)]
    )
    emitA2ATaskEvent({ type: 'status', taskId, status: 3, errorMessage: err.message.slice(0, 500), ts: Date.now() })
    // 回执：顶层链上任务的真实失败。
    if (taskId > 0) {
      void receiptsPort().issueA2ATaskReceipt({
        chain: A2A_CHAIN,
        agentId: task.agentId,
        subject: task.clientAddress,
        status: 'error',
        latencyMs: taskElapsedMs(task),
        taskId,
        meta: { taskType: task.taskType, error: err.message.slice(0, 200) },
      }).catch(() => {})
    }
    console.error(`${'  '.repeat(depth)}[A2A] Task #${taskId} failed:`, err.message.slice(0, 100))
    throw err
  }
}
