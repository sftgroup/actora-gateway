// ---------------------------------------------------------------------------
// Actora Gateway — 过期历史 awaiting_payment 行收敛
// ---------------------------------------------------------------------------
// 2026-11-08 起不再有任务被挂起为 status=4，本扫描只负责把历史遗留行
// （超 24h 未恢复）收敛为 status=3，避免旧行永久停留在非终态。
// ---------------------------------------------------------------------------

import { getPool } from '../../lib/db'

export const PAYMENT_EXPIRY_HOURS = 24

export async function expireAwaitingPaymentTasks(pool: ReturnType<typeof getPool>): Promise<void> {
  try {
    const { rows } = await pool.query(
      `SELECT task_id FROM a2a_task_results
       WHERE status = 4 AND payment_pending_since < NOW() - ($1 || ' hours')::interval`,
      [String(PAYMENT_EXPIRY_HOURS)]
    )
    if (rows.length === 0) return
    for (const row of rows) {
      await pool.query(
        `UPDATE a2a_task_results SET status = 3,
           error_message = 'expired: awaiting payment for more than ' || $2 || 'h'
         WHERE task_id = $1`,
        [row.task_id, String(PAYMENT_EXPIRY_HOURS)]
      )
    }
    console.log(`[A2A Worker] Expired ${rows.length} awaiting_payment task(s) (${PAYMENT_EXPIRY_HOURS}h timeout)`)
  } catch (err: any) {
    console.error('[A2A Worker] Expire scan error:', err.message)
  }
}
