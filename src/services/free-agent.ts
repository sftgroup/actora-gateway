// ---------------------------------------------------------------------------
// Actora Gateway — 免费 Agent 口径（L0 游客可调用）
// ---------------------------------------------------------------------------
// 「免费」必须是可判定的，而不是「没配价就当免费」：
//   真实存在（agents 有行）+ 没有活跃订阅计划 + 没有有效按次单价。
//
// 只要 Agent 有任一付费口径（订阅计划或按次价），游客就无权调用——必须登录
// 钱包（L1），再走订阅 / 按次授权；免费 Agent 允许无 access_token 直接对话。
//
// 读库失败按「付费」处理（fail-closed），避免一次超时把付费 Agent 误放行。
// ---------------------------------------------------------------------------

import { getPool } from '../lib/db'
import { log } from './chain-data-reader'
import { resolvePerCallUsdCents } from './per-call-price'

export async function isFreeAgent(agentId: number, chain: string): Promise<boolean> {
  if (!Number.isInteger(agentId) || agentId === 0) return false
  // 中心化 Agent（负 ID）的归属与计划都在平台库：chain 固定按 central 查。
  const central = agentId < 0

  try {
    const { rows: exists } = await getPool().query(
      central
        ? `SELECT 1 FROM agents WHERE id = $1 AND chain = 'central' LIMIT 1`
        : `SELECT 1 FROM agents WHERE id = $1 AND chain = $2 LIMIT 1`,
      central ? [agentId] : [agentId, chain]
    )
    if (exists.length === 0) return false

    // 按次价（resolvePerCallUsdCents 内部把负 ID 映射到 central）。
    if ((await resolvePerCallUsdCents(agentId, chain)) !== null) return false

    const { rows: plans } = await getPool().query(
      central
        ? `SELECT 1 FROM central_plans WHERE agent_id = $1 AND active = true LIMIT 1`
        : `SELECT 1 FROM subscription_plans WHERE agent_id = $1 AND chain = $2 AND active = true LIMIT 1`,
      central ? [agentId] : [agentId, chain]
    )
    return plans.length === 0
  } catch (err) {
    log.warn(`isFreeAgent failed (agent=${agentId} chain=${chain}): ${(err as Error).message}`)
    return false
  }
}
