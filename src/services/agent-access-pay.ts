// ---------------------------------------------------------------------------
// Actora Gateway — A2A 委派按次付费（R19.7 / T5，x402 余额模式）
// ---------------------------------------------------------------------------
// A2A 编排是服务端→服务端（a2a-worker 内部 tool call），不能套 x402Guard
// HTTP 中间件做 402 握手；MPP 的 voucher 需 payer 每次 EIP-712 签名，worker
// 也无法自动完成。唯一可行 = x402 余额模式：主 agent 客户端预充值入 ledger
// （verifyAndCredit / a2a settle），每次委派由服务端原子 deduct 1 单位。
//
// 决策链（引擎能力已上收 infraX，本文件只注入策略参数）：
//   canAccessAgentOrPay(sub, agentId)
//     PC-1 resolveAccess({composer})：
//       offchain 源 = 拥有/订阅（多链）→ 放行（不扣费）
//     ├─ 命中 → mode='subscription'
//     └─ 未命中 → PC-2 deductForAccess(sub, agentId, price, {ref})：
//          · 余额足够 → 原子 deduct + a2a_pay_log 审计（ref 幂等）→ mode='pay-per-call'
//          · 余额不足 / 未启用 → 拒绝（提示充值或订阅）
// ---------------------------------------------------------------------------

import { randomUUID } from 'node:crypto'
import { getPool } from '../lib/db'
import { canAccessAgent } from './agent-access'
import { config } from '../config'
import { paymentsService } from './payments'
import { priceWei } from './x402'
import { log } from './chain-data-reader'
import { PENDING_RAIL, type PaymentRail } from './a2a-pay-log'

export interface A2AAccessResult {
  allowed: boolean
  /** 'subscription' | 'pay-per-call' | 'denied' */
  mode: 'subscription' | 'pay-per-call' | 'denied'
  /** 按次付费时扣减的 wei（否则 0）。 */
  amountWei: string
  /** 余额不足（可等待付款后 resume）时为 true。 */
  insufficient?: boolean
  /** 待付款信息（insufficient=true 时携带，供前端渲染付款按钮）。 */
  payment?: { payTo: string; priceWei: string }
  reason?: string
}

function x402Enabled(): boolean {
  return Boolean(config.x402Enabled && config.x402PayTo && paymentsService.x402?.available())
}

/**
 * A2A 委派访问边界：拥有/订阅 放行；否则余额足够时按次扣费放行。
 * 判定与扣费均上收引擎（PC-1 组合器 + PC-2 按次扣费），本函数负责业务信封
 * （mode / amountWei / insufficient / payment）。
 */
export async function canAccessAgentOrPay(
  subscriber: string,
  agentId: number,
  opts?: { refId?: string; rail?: PaymentRail },
): Promise<A2AAccessResult> {
  const sub = (subscriber || '').toLowerCase()
  if (!sub || sub === 'unknown') {
    return { allowed: false, mode: 'denied', amountWei: '0', reason: 'unknown subscriber' }
  }

  // 1. 拥有/订阅 → 放行，不扣费。
  //    PC-1：走引擎默认组合器，宿主只注入「已授权」子判定来源（ownership + 多链订阅）。
  let entitled = false
  try {
    entitled = await paymentsService.resolveAccess(sub, agentId, {
      composer: {
        offchain: async (s, r) => {
          try {
            return await canAccessAgent(s, Number(r))
          } catch (err) {
            log.warn(`canAccessAgentOrPay: canAccessAgent failed: ${(err as Error).message}`)
            return false
          }
        },
        order: ['offchain'],
      },
    })
  } catch (err) {
    log.warn(`canAccessAgentOrPay: resolveAccess failed: ${(err as Error).message}`)
  }
  if (entitled) return { allowed: true, mode: 'subscription', amountWei: '0' }

  // 2. 按次付费（x402 余额模式）
  if (!x402Enabled()) {
    return { allowed: false, mode: 'denied', amountWei: '0', reason: 'No subscription access to this agent' }
  }

  const price = priceWei()
  if (price <= 0n) {
    return { allowed: false, mode: 'denied', amountWei: '0', reason: 'x402 price misconfigured' }
  }

  // 充值引导目标：统一指向当前生效 EOA config.x402PayTo（P1 修复，单一事实源）。
  // 与 billing/balance.payTo、Session Key 白名单（resolveUserX402PaySession）及前端
  // 引导同源，避免「引导 A、执行 B」——挂起任务 payment_pay_to / error_message 也随
  // 此写入当前 payTo，而非写入时的 escrow 金库地址。
  // escrow 金库托管不在此暴露：前端经 /api/v1/x402/info 的 escrowAddress 走 deposit()。
  const payTo = config.x402PayTo
  const refId = String(opts?.refId ?? `a2a:${randomUUID()}`)
  const rail = opts?.rail ?? 'x402'

  try {
    // PC-2：引擎按次扣费 —— 审计占位（ref 幂等短路）→ 原子 deduct → 事件。
    const charged = await paymentsService.deductForAccess(sub, String(agentId), price, { ref: refId })
    if (!charged.ok) {
      const balance = await paymentsService.balanceOf(sub).catch(() => 0n)
      return {
        allowed: false,
        mode: 'denied',
        amountWei: '0',
        insufficient: true,
        payment: { payTo, priceWei: price.toString() },
        reason: `Insufficient x402 balance (${balance.toString()} wei) — top up or subscribe to this agent`,
      }
    }
    // 同一 ref（task）此前已结算 → 引擎幂等短路，不重复扣费。
    if (charged.idempotent) {
      log.info(`A2A pay-per-call already settled (ref=${refId}) — skip deduct`)
      return { allowed: true, mode: 'pay-per-call', amountWei: '0' }
    }

    // 回填真实 rail（引擎审计 entry 不含 rail 维度；REQ-4 前端按 rail 展示支付方式）。
    await getPool().query(
      `UPDATE a2a_pay_log SET rail = $4 WHERE payer = $1 AND agent_id = $2 AND ref_id = $3 AND rail = $5`,
      [sub, agentId, refId, rail, PENDING_RAIL]
    ).catch((err) => log.warn(`canAccessAgentOrPay: rail annotate failed: ${(err as Error).message}`))

    log.info(`A2A pay-per-call: subscriber=${sub} agentId=${agentId} deducted=${price.toString()} wei (ref=${refId}, rail=${rail})`)
    return { allowed: true, mode: 'pay-per-call', amountWei: price.toString() }
  } catch (err) {
    log.warn(`canAccessAgentOrPay: balance/deduct failed: ${(err as Error).message}`)
    return { allowed: false, mode: 'denied', amountWei: '0', reason: 'Payment rail error' }
  }
}
