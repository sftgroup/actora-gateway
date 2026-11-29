// ---------------------------------------------------------------------------
// Actora Gateway — A2A Worker 候选 agent 支付信誉排序（P4.5）
// ---------------------------------------------------------------------------

import { rankAgentsByPaymentReputation, type RankedAgent } from '../a2a-ranking'
import { reputationChainPort } from '../../shared/contracts'
import { A2A_REPUTATION_CHAIN } from './constants'
import type { AgentInfo } from './constants'

/**
 * 读取候选 agent 的支付信誉并按「weight → settledCount → baseScore」排序。
 * Oracle 未部署 / 读取失败一律按 0 处理（readOracleReputation 内部不抛错），
 * 排序绝不阻断委派主流程。
 */
export async function rankAccessibleAgents(agents: AgentInfo[]): Promise<Array<RankedAgent<AgentInfo>>> {
  const candidates = await Promise.all(
    agents.map(async (agent) => {
      const rep = await reputationChainPort().readOracleReputation(A2A_REPUTATION_CHAIN, agent.id)
      return {
        ...agent,
        agentId: agent.id,
        weight: rep?.weight ?? 0n,
        settledCount: rep?.settledCount ?? 0,
      }
    }),
  )
  const ranked = rankAgentsByPaymentReputation(candidates)
  for (const r of ranked) {
    console.log(
      `[a2a-ranking] ${JSON.stringify({
        agentId: r.agentId,
        weight: r.weight,
        settledCount: r.settledCount,
        score: r.score,
        reason: r.reason,
      })}`,
    )
  }
  return ranked
}
