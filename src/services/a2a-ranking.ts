// ---------------------------------------------------------------------------
// Actora Gateway — P4.5 A2A 候选 agent 的支付信誉排序
// ---------------------------------------------------------------------------
// 排序规则（可解释、纯函数）：
//   1. weight 降序（PaymentReputationOracle.getPaymentReputation 的 WAD 权重）
//   2. weight 相同 → settledCount 降序
//   3. 再相同 → 现有规则分数 baseScore 降序
//   4. 最后按 agentId 升序（确定性兜底）
//
// 读不到 / 未部署时 weight=0、settledCount=0（由调用方把 null 归一为 0），
// 绝不抛错中断 A2A 主流程。
// ---------------------------------------------------------------------------

export interface PaymentReputationCandidate {
  agentId: number
  /** WAD（1e18 = 满分 1）；支持 bigint / 十进制字符串 / 数字。 */
  weight?: bigint | number | string | null
  settledCount?: bigint | number | string | null
  /** 现有排序规则的分数（越大越优先），缺省 0。 */
  baseScore?: number
}

export interface RankedAgent<T> {
  agentId: number
  /** WAD 十进制字符串（JSON 安全）。 */
  weight: string
  settledCount: number
  /** 0–1 的信誉分（weight / 1e18，截断到 1，保留 6 位小数）。 */
  score: number
  reason: string
  agent: T
}

function toBigInt(value: unknown): bigint {
  if (typeof value === 'bigint') return value < 0n ? 0n : value
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value <= 0) return 0n
    return BigInt(Math.trunc(value))
  }
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) return BigInt(value.trim())
  return 0n
}

function toCount(value: unknown): number {
  const n = Number(toBigInt(value))
  return Number.isFinite(n) && n > 0 ? n : 0
}

function scoreOf(weight: bigint): number {
  const raw = Number(weight) / 1e18
  if (!Number.isFinite(raw)) return 1
  return Math.round(Math.min(1, Math.max(0, raw)) * 1e6) / 1e6
}

/** 纯函数：不读链、不读库，输入即排序依据。 */
export function rankAgentsByPaymentReputation<T extends PaymentReputationCandidate>(
  candidates: T[],
): Array<RankedAgent<T>> {
  const normalized = candidates.map((agent) => {
    const weight = toBigInt(agent.weight)
    const settledCount = toCount(agent.settledCount)
    const baseScore = Number.isFinite(agent.baseScore) ? Number(agent.baseScore) : 0
    return { agent, agentId: agent.agentId, weight, settledCount, baseScore }
  })

  normalized.sort((a, b) => {
    if (a.weight !== b.weight) return a.weight > b.weight ? -1 : 1
    if (a.settledCount !== b.settledCount) return b.settledCount - a.settledCount
    if (a.baseScore !== b.baseScore) return b.baseScore - a.baseScore
    return a.agentId - b.agentId
  })

  return normalized.map(({ agent, agentId, weight, settledCount, baseScore }) => ({
    agentId,
    weight: weight.toString(),
    settledCount,
    score: scoreOf(weight),
    reason:
      `weight=${weight.toString()} settled=${settledCount} base=${baseScore} ` +
      '（weight 降序 → settledCount 降序 → baseScore 降序 → agentId 升序）',
    agent,
  }))
}
