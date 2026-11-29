// ---------------------------------------------------------------------------
// Actora Gateway — MCP A2A protocol handlers
// ---------------------------------------------------------------------------

import { A2A_ABI, formatBigInts, getContract, toObj } from '../chains'
import type { ToolHandler } from '../types'

export const a2aHandlers: Record<string, ToolHandler> = {
  'actora_a2a_get_task': async ({ args, ck, chain, chainLabel, chainId }) => {
    const t = await getContract(ck, chain.a2aProtocol, A2A_ABI).getTask(Number(args.taskId))
    return { ...toObj(['taskId', 'agentId', 'taskType', 'inputData', 'outputData', 'status', 'clientAddress', 'createdAt', 'completedAt'], t), chain: chainLabel, chainId }
  },
  'actora_a2a_my_tasks': async ({ args, ck, chain, chainLabel, chainId }) => {
    const ids = await getContract(ck, chain.a2aProtocol, A2A_ABI).getUserTasks(args.userAddress as string)
    return { taskIds: formatBigInts(ids), user: args.userAddress, chain: chainLabel, chainId }
  },
  'actora_a2a_agent_card': async ({ args, ck, chain, chainLabel, chainId }) => {
    const card = await getContract(ck, chain.a2aProtocol, A2A_ABI).getAgentCard(Number(args.agentId))
    const [, aId, name, , , capabilities, supportedTasks, comm, auth, , isActive] = card
    return { agentId: Number(aId), name, capabilities, supportedTasks, communicationProtocol: comm, authenticationMethod: auth, isActive, chain: chainLabel, chainId }
  },
  'actora_a2a_create_task': async ({ chain, chainLabel, chainId }) => {
    return { _writeOp: true, message: `WRITE. Create task via wallet client on ${chainLabel}.`, contract: chain.a2aProtocol, chain: chainLabel, chainId }
  },
  'actora_a2a_complete_task': async ({ chain, chainLabel, chainId }) => {
    return { _writeOp: true, message: `WRITE. Complete task via wallet client on ${chainLabel}.`, contract: chain.a2aProtocol, chain: chainLabel, chainId }
  },
}
