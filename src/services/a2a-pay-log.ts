// ---------------------------------------------------------------------------
// Actora Gateway — A2A 按次付费审计日志（a2a_pay_log）共享约定与查询
// ---------------------------------------------------------------------------
// 集中承载 a2a_pay_log 表的类型与查询，供 a2a-worker（emit payments）与
// routes/a2a（task-result / SSE replay）复用，避免同 SQL+映射双实现。
//
// ref 约定：顶层与子委派统一使用 `task:<rootTaskId>` 作为 ref_id，故按根任务
// id 一次可查回该任务全部实际扣费（AItrader REQ-4）。
// ---------------------------------------------------------------------------

import { getPool } from '../lib/db'
import type { A2APaymentLogInfo } from './a2a-events'
import { a2aTaskRef, PENDING_RAIL, type PaymentRail } from '../shared/a2a-ref'
import type { A2APaymentLogPort } from '../shared/contracts'

// P3-2a 纯逻辑下沉：PaymentRail / PENDING_RAIL / TASK_REF_PREFIX / a2aTaskRef
// 已迁至 shared/a2a-ref.ts，本文件保留 loadTaskPayments 并 re-export 原符号。
export * from '../shared/a2a-ref'

/** 按任务 ref 从审计表加载实际扣费明细（AItrader REQ-4）。 */
export async function loadTaskPayments(taskId: number): Promise<A2APaymentLogInfo[]> {
  const { rows } = await getPool().query<{
    payer: string; agent_id: number; amount_wei: string; token: string | null; ref_id: string; rail: string | null; created_at: Date
  }>(
    `SELECT payer, agent_id, amount_wei, token, ref_id, rail, created_at
     FROM a2a_pay_log WHERE ref_id = $1 ORDER BY created_at ASC`,
    [a2aTaskRef(taskId)]
  ).catch(() => ({ rows: [] }))
  return rows.map((r) => ({
    payer: r.payer,
    agentId: r.agent_id,
    amountWei: r.amount_wei,
    token: r.token,
    refId: r.ref_id,
    rail: r.rail === PENDING_RAIL ? null : (r.rail as PaymentRail | null),
    createdAt: r.created_at.toISOString(),
  }))
}

/** P3-2c：G3 → G4 端口薄绑定（loadPayments 直连 loadTaskPayments；rail 结构与契约等价，无需断言）。 */
export const a2aPaymentLogPort: A2APaymentLogPort = { loadPayments: loadTaskPayments }
