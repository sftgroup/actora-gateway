// ---------------------------------------------------------------------------
// Actora Gateway — x402 结算限流（单 Agent RPM / 单租户日上限 / 异常循环）
// ---------------------------------------------------------------------------
// 只统计「成功 settle」事件 + 未过期的预占行：
//   · 挑战阶段反复请求不会直接打到 Keel，但会消耗 RPM（防刷挑战）；
//   · 日上限按 UTC 自然日，与月额度的 UTC 自然月口径一致。
// ---------------------------------------------------------------------------

import { config } from '../config'
import { getPool } from '../lib/db'

export interface AgentRpmState {
  limited: boolean
  count: number
  limit: number
  retryAfter: number
}

export interface TenantDailyState {
  limited: boolean
  used: number
  limit: number
}

/** 单 Agent 近 60s 的结算尝试次数（成功事件 + 有效预占）。 */
export async function checkAgentRpm(agentId: number): Promise<AgentRpmState> {
  const limit = config.x402AgentRpmLimit
  if (!Number.isFinite(limit) || limit <= 0) {
    return { limited: false, count: 0, limit: 0, retryAfter: 0 }
  }

  const { rows } = await getPool().query(
    `SELECT (
        (SELECT count(*) FROM x402_settlement_events
          WHERE agent_id = $1 AND created_at > now() - interval '60 seconds')
      + (SELECT count(*) FROM x402_settlement_reservations
          WHERE agent_id = $1 AND created_at > now() - interval '60 seconds' AND expires_at > now())
     )::int AS n`,
    [agentId],
  )
  const count = Number(rows[0]?.n ?? 0)
  return {
    limited: count >= limit,
    count,
    limit,
    retryAfter: count >= limit ? 60 : 0,
  }
}

/** 单租户 UTC 当日成功结算次数。 */
export async function getTenantDailySettlements(tenantId: string): Promise<number> {
  const { rows } = await getPool().query(
    `SELECT count(*)::int AS n
       FROM x402_settlement_events
      WHERE tenant_id = $1
        AND created_at >= date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'`,
    [tenantId],
  )
  return Number(rows[0]?.n ?? 0)
}

/** 单租户日上限检查（limit <= 0 时关闭）。 */
export async function checkTenantDailyLimit(tenantId: string): Promise<TenantDailyState> {
  const limit = config.x402TenantDailyLimit
  if (!Number.isFinite(limit) || limit <= 0) {
    return { limited: false, used: 0, limit: 0 }
  }
  const used = await getTenantDailySettlements(tenantId)
  return { limited: used >= limit, used, limit }
}

/**
 * 异常循环计数：窗口内同一 payer → 同一 Agent 的成功结算次数。
 * 用于在结算成功后告警（不在事前拦截，避免误伤正常重试）。
 */
export async function countRecentSettlesByPayer(
  tenantId: string,
  agentId: number,
  payer: string,
): Promise<number> {
  const minutes = Math.max(1, config.x402LoopWindowMinutes)
  const { rows } = await getPool().query(
    `SELECT count(*)::int AS n
       FROM x402_settlement_events
      WHERE tenant_id = $1
        AND agent_id = $2
        AND lower(payer) = lower($3)
        AND created_at > now() - ($4 || ' minutes')::interval`,
    [tenantId, agentId, payer, String(minutes)],
  )
  return Number(rows[0]?.n ?? 0)
}
