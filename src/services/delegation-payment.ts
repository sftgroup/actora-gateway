// ---------------------------------------------------------------------------
// Actora Gateway — A2A 委派访问编排（R19.7 / AItrader REQ-1）
// ---------------------------------------------------------------------------
// 2026-10-22 口径变更：按次调用不再走 x402 预充值余额，也不需要「先代付再重试」。
//   · 拥有/订阅 → 放行；
//   · 未订阅 → canAccessAgentOrPay 内部完成 session 授权额度校验并记账放行；
//   · 未授权 / 超限 / 待审批 → access.insufficient=true，由调用方挂起为
//     awaiting_payment（提示用户创建 session 授权或走审批），不再自动转账。
// ---------------------------------------------------------------------------

import { config } from '../config'
import { canAccessAgentOrPay, type A2AAccessResult } from './agent-access-pay'
import { a2aTaskRef } from './a2a-pay-log'
import type { SpendGate } from './spend-policy'

export interface ResolvedDelegationPayer {
  /** 扣费主体（始终是任务客户端地址；资金留在其智能账户）。 */
  payer: string
  /** 访问判定（allowed 时已记账放行）。 */
  access: A2AAccessResult
  /** 花费策略拒绝/待审批的投影（未触发策略时为 undefined）。 */
  spend?: SpendGate
}

/** 花费策略拒绝/待审批的上下文（随 awaiting_payment 一起下发给前端）。 */
export interface SpendPolicyNotice {
  code: string
  reason: string
  approvalId?: number
}

/** 委派需授权：任务挂起为 awaiting_payment，等待用户授权/审批后 resume。 */
export class AwaitingPaymentError extends Error {
  rootTaskId: number
  payer: string
  targetAgentId: number
  payTo: string
  /** USDC 最小单位（082 起按次结算资产固定为 USDC）。 */
  priceWei: string
  token?: string
  tokenSymbol?: string
  tokenDecimals?: number
  priceUsdCents?: number
  refId: string
  /** 可用处理方式：授权 session key（含审批队列）。预付费已下线。 */
  payOptions: { prepay: boolean; sessionKey: boolean; spendPolicy?: SpendPolicyNotice }

  constructor(opts: {
    rootTaskId: number
    payer: string
    targetAgentId: number
    payTo: string
    priceWei: string
    token?: string
    tokenSymbol?: string
    tokenDecimals?: number
    priceUsdCents?: number
    refId: string
    payOptions?: { prepay: boolean; sessionKey: boolean; spendPolicy?: SpendPolicyNotice }
  }) {
    const unit = opts.tokenSymbol ?? 'wei'
    super(`A2A delegation to Agent #${opts.targetAgentId} requires authorization (${opts.priceWei} ${unit} to ${opts.payTo})`)
    this.name = 'AwaitingPaymentError'
    this.rootTaskId = opts.rootTaskId
    this.payer = opts.payer
    this.targetAgentId = opts.targetAgentId
    this.payTo = opts.payTo
    this.priceWei = opts.priceWei
    this.token = opts.token
    this.tokenSymbol = opts.tokenSymbol
    this.tokenDecimals = opts.tokenDecimals
    this.priceUsdCents = opts.priceUsdCents
    this.refId = opts.refId
    this.payOptions = opts.payOptions ?? { prepay: false, sessionKey: true }
  }
}

/**
 * 委派访问编排：拥有/订阅 → 放行；否则按 session 授权额度记账放行。
 * 无订阅且无有效授权 → access.insufficient 保持，调用方挂起 awaiting_payment。
 */
export async function resolveDelegationPayer(
  taskClientAddress: string,
  targetAgentId: number,
  refId: string,
): Promise<ResolvedDelegationPayer> {
  const access = await canAccessAgentOrPay(taskClientAddress, targetAgentId, {
    refId,
    chain: config.sessionKeyChain,
  })
  if (access.allowed) return { payer: taskClientAddress, access }

  const spend: SpendGate | undefined = access.spendCode
    ? {
        allow: false,
        code: access.spendCode as SpendGate['code'],
        reason: access.reason ?? '',
        decision: access.approvalId ? 'needs_approval' : 'deny',
        remainingWei: '0',
        ...(access.approvalId ? { approvalId: access.approvalId } : {}),
      }
    : undefined

  return { payer: taskClientAddress, access, ...(spend ? { spend } : {}) }
}

/**
 * 顶层 on-chain 任务门禁：与子委派共用同一判定。
 * - 拥有/订阅/授权额度内 → 返回放行；
 * - 未授权 / 超限 / 待审批 → 抛 AwaitingPaymentError（挂起 awaiting_payment）；
 * - 无付款 rail（unknown 等）→ 直接抛错失败（不挂起）。
 */
export async function assertTopLevelTaskAccess(
  clientAddress: string,
  agentId: number,
  taskId: number,
): Promise<void> {
  const refId = a2aTaskRef(taskId)
  const { access } = await resolveDelegationPayer(clientAddress, agentId, refId)
  if (access.allowed) return
  if (access.insufficient && access.payment) {
    throw new AwaitingPaymentError({
      rootTaskId: taskId,
      payer: clientAddress,
      targetAgentId: agentId,
      payTo: access.payment.payTo,
      priceWei: access.payment.priceWei,
      token: access.payment.token,
      tokenSymbol: access.payment.tokenSymbol,
      tokenDecimals: access.payment.tokenDecimals,
      priceUsdCents: access.payment.priceUsdCents,
      refId,
      payOptions: {
        prepay: false,
        sessionKey: true,
        ...(access.spendCode
          ? {
              spendPolicy: {
                code: access.spendCode,
                reason: access.reason ?? '',
                ...(access.approvalId ? { approvalId: access.approvalId } : {}),
              },
            }
          : {}),
      },
    })
  }
  throw new Error(`No access to Agent #${agentId}: ${access.reason ?? 'not owned/subscribed, no payment rail'}`)
}
