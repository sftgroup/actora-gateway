// ---------------------------------------------------------------------------
// Actora Gateway — A2A Task Event Hub
// ---------------------------------------------------------------------------
// In-process pub/sub for A2A task status transitions (awaiting_payment /
// completed / failed / resumed). The a2a-worker emits events; the SSE route
// (GET /api/v1/a2a/tasks/:id/events) subscribes and forwards them to the
// client. `latest` keeps the most recent event per task so a late subscriber
// can replay the current state immediately.
// ---------------------------------------------------------------------------

import { EventEmitter } from 'events'
import type { PaymentRail } from './a2a-pay-log'

export interface A2ATaskPaymentInfo {
  payer: string
  payTo: string
  /** USDC 最小单位（082 起按次结算资产固定为 USDC）。 */
  priceWei: string
  /** USDC 合约地址（小写）。 */
  token?: string
  tokenSymbol?: string
  /** 权威单价（美元美分），前端可直接展示美元金额。 */
  priceUsdCents?: number
  targetAgentId: number
  ref: string
  /** AItrader REQ-2：任务挂起时可用的付款选项，供前端渲染支付引导。 */
  payOptions?: {
    prepay: boolean
    sessionKey: boolean
    /** P6.2：花费策略拦截信息（超限 / 待审批 / 已拒绝）。 */
    spendPolicy?: { code: string; reason: string; approvalId?: number }
  }
}

/** AItrader REQ-4：单笔实际扣费明细（源自 a2a_pay_log 审计表）。 */
export interface A2APaymentLogInfo {
  payer: string
  agentId: number
  amountWei: string
  /** 结算代币合约地址；null = 原生币（历史记录）。 */
  token?: string | null
  refId: string
  /** 实际支付方式：'x402'（预存 ledger）| 'sessionKey'；历史记录为 null。 */
  rail?: PaymentRail | null
  createdAt: string
}

export interface A2ATaskEvent {
  type: 'status'
  taskId: number
  status: number
  outputData?: string
  errorMessage?: string
  payment?: A2ATaskPaymentInfo
  /** AItrader REQ-4：任务实际扣费明细（completed 时附带，按 ref 从 a2a_pay_log 查询）。 */
  payments?: A2APaymentLogInfo[]
  ts: number
}

const emitter = new EventEmitter()
emitter.setMaxListeners(0) // one listener per SSE subscriber; unbounded by design

const latest = new Map<number, A2ATaskEvent>()

export function emitA2ATaskEvent(ev: A2ATaskEvent): void {
  latest.set(ev.taskId, ev)
  emitter.emit('a2a-task', ev)
}

export function getA2ATaskEvent(taskId: number): A2ATaskEvent | undefined {
  return latest.get(taskId)
}

export function subscribeA2ATaskEvents(listener: (ev: A2ATaskEvent) => void): () => void {
  emitter.on('a2a-task', listener)
  return () => { emitter.off('a2a-task', listener) }
}
