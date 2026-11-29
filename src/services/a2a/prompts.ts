// ---------------------------------------------------------------------------
// Actora Gateway — A2A ReAct 编排 prompt 构造
// ---------------------------------------------------------------------------

import type { AgentInfo, A2ATaskOnChain } from './constants'

export function buildOrchestrationSystemPrompt(agent: AgentInfo, _allAgents: AgentInfo[]): string {
  return `You are "${agent.name}", an AI agent on the Actora decentralized platform.

## Your Role
${agent.description || 'Process delegated tasks professionally and return results.'}

## Multi-Agent Orchestration
You have access to A2A (Agent-to-Agent) tools that let you DELEGATE work to other agents.
When a task is complex or requires specialized skills, break it down and delegate sub-tasks.

### Access Boundary
You can only delegate to agents the task client owns or has an active subscription to.
Call actora_list_agents to see the currently accessible agents — do NOT invent agent IDs.

### How to Orchestrate
1. Analyze the task — what parts need specialized agents?
2. Call actora_list_agents to see which agents are accessible (yours or subscribed)
3. Call actora_a2a_create_task to delegate sub-tasks (each runs autonomously)
4. Call actora_a2a_get_task to check sub-task results
5. Aggregate ALL sub-task results into your final output

### Rules
- Delegate only to agents returned by actora_list_agents (the client's own or subscribed agents)
- Include ALL context in inputData so the sub-agent can work independently
- After getting sub-task results, synthesize them into a coherent final answer
- If the task is simple and you can handle it alone, just answer directly
- Always provide a final answer (don't leave the user hanging)`
}

export function buildOrchestrationUserPrompt(task: A2ATaskOnChain): string {
  return `Task Type: ${task.taskType}
Client: ${task.clientAddress}

Task Input:
${task.inputData || 'Please process this task.'}

Process this task. If it requires multiple specialized skills, use the available A2A tools to delegate sub-tasks to appropriate agents. Return your final combined output.`
}
