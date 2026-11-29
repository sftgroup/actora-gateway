// ---------------------------------------------------------------------------
// Actora Gateway — A2A ReAct 工具 schema
// ---------------------------------------------------------------------------

export const A2A_TOOLS = [
  {
    type: 'function' as const,
    function: {
      name: 'actora_a2a_create_task',
      description: 'DELEGATE work to another Actora agent. Sub-tasks are processed off-chain inline (the user pays gas only for the top-level on-chain task). Use this when you need another agent\'s expertise. The sub-task result is returned to you once processed.',
      parameters: {
        type: 'object',
        properties: {
          targetAgentId: { type: 'integer', description: 'The agent ID to delegate to' },
          taskType: { type: 'string', description: 'Type of task (e.g., "audit", "analyze", "summarize", "translate")' },
          inputData: { type: 'string', description: 'Full task description. Include ALL context the sub-agent needs.' },
        },
        required: ['targetAgentId', 'taskType', 'inputData'],
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'actora_a2a_get_task',
      description: 'Check the status and result of an A2A task by ID. Use to check if a delegated sub-task has completed.',
      parameters: {
        type: 'object',
        properties: { taskId: { type: 'integer', description: 'The task ID to query' } },
        required: ['taskId'],
      },
    },
  },
  {
    type: 'function' as const,
    function: {
      name: 'actora_list_agents',
      description: 'List agents the task client can delegate to (agents they own or have an active subscription to), with their IDs, names, and descriptions. Use this to discover which agents can help with sub-tasks.',
      parameters: { type: 'object', properties: {} },
    },
  },
]

export type A2ATools = typeof A2A_TOOLS
