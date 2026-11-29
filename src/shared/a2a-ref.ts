// 下沉到 shared（P3-2a）：A2A 按次付费 ref / rail 约定，纯类型与常量，
// 零 DB，供 G3（a2a-worker / emit）与 G4（a2a-pay-log 查询）共享。
// 原 services/a2a-pay-log.ts 仅保留 loadTaskPayments 并 re-export 本文件。

/** A2A 按次付费的实际支付方式（a2a_pay_log.rail）。`sessionKey` / null 均为历史记录。 */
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
