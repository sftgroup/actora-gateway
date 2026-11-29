// ---------------------------------------------------------------------------
// Actora Gateway — x402 告警（统一出口：飞书 / 通用 Webhook）
// ---------------------------------------------------------------------------
// 告警必须「尽力而为」：任何失败都不能影响收款主流程。
// 同一 dedupeKey 5 分钟内只推送一次，避免循环检测/容量巡检刷屏。
// 实际投递由 services/alert-channel.ts 统一处理。
// ---------------------------------------------------------------------------

import { resetAlertDedupe, sendAlert } from './alert-channel'

export type X402AlertType =
  | 'x402.pack_low'
  | 'x402.settler_low'
  | 'x402.self_dealing'
  | 'x402.amount_mismatch'
  | 'x402.loop_detected'
  | 'x402.commit_failed'

const DEDUPE_MS = 5 * 60_000

/** 发送一条 x402 告警；永不抛错。 */
export async function sendX402Alert(
  type: X402AlertType,
  payload: Record<string, unknown>,
  dedupeKey?: string,
): Promise<void> {
  await sendAlert(type, payload, {
    dedupeKey: dedupeKey ?? type,
    dedupeMs: DEDUPE_MS,
  })
}

/** 测试用：清空去重窗口。 */
export function resetX402AlertDedupe(): void {
  resetAlertDedupe()
}
