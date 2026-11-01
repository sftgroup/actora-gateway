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

/** A2A 按次付费的实际支付方式（a2a_pay_log.rail）。历史记录为 null。 */
export type PaymentRail = 'x402' | 'sessionKey'

/**
 * PC-2 审计占位标记：`ActoraPaymentStore.recordAccessDeduction` 先写入该值占位
 * （ref_id 幂等短路），扣费成功后由调用方回填真实 rail，扣费失败由
 * `deleteAccessDeduction` 据此回滚。绝不会与真实 rail / 历史 null 混淆。
 */
export const PENDING_RAIL = '__pending__'

/** 任务 ref 前缀约定（见文件头说明）。 */
export const TASK_REF_PREFIX = 'task:'

/** 由任务 id 构造统一 ref_id：`task:<id>`。 */
export function a2aTaskRef(taskId: number): string {
  return `${TASK_REF_PREFIX}${taskId}`
}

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
