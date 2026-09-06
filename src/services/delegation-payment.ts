// ---------------------------------------------------------------------------
// Actora Gateway — A2A 委派代付通道解析（R19.7 / AItrader REQ-1，共存修法）
// ---------------------------------------------------------------------------
// 委派未订阅 agent 时的代付编排：先机关 agent 自主钱包（MPC）自动代付，再端用户
// x402-pay Session Key 自动代付。每次代付成功后以代付地址为 payer 重试
// canAccessAgentOrPay 扣费放行；失败则将 access 原样返回，由调用方挂起为
// awaiting_payment（人工付款）。
//
// 共存修法：Session Key 只直转 EOA config.x402PayTo——x402-pay 模板禁止 calldata
// （纯 value 转账），无法触发 escrow 的 deposit()，所以转账目标固定为 EOA，而非
// access.payment.payTo（配置 escrow 金库时该值指向金库地址）。verify native 路径①
// 入账 ledger；escrow 路径②（deposit）留给人力预存 / agent MPC，二者并存。
// ---------------------------------------------------------------------------

import { config } from '../config'
import { canAccessAgentOrPay, type A2AAccessResult } from './agent-access-pay'
import { tryAutoPayForDelegation } from './agent-payer'
import { trySessionKeyPayForDelegation, isUserSessionPayerEnabled } from './user-session-payer'
import { a2aTaskRef } from './a2a-pay-log'

export interface ResolvedDelegationPayer {
  /** 最终作为扣费 payer 的地址（用户自身，或代付成功的 MPC 钱包 / Session 地址）。 */
  payer: string
  /** 最后一次 canAccessAgentOrPay 的访问判定（allowed 时已扣费放行）。 */
  access: A2AAccessResult
}

/** 委派需付款且余额不足：任务挂起为 awaiting_payment，等待充值后 resume。 */
export class AwaitingPaymentError extends Error {
  rootTaskId: number
  payer: string
  targetAgentId: number
  payTo: string
  priceWei: string
  refId: string
  /** AItrader REQ-2：挂起时可用的付款选项（预存 + Session Key 自动扣费）。 */
  payOptions: { prepay: boolean; sessionKey: boolean }

  constructor(opts: { rootTaskId: number; payer: string; targetAgentId: number; payTo: string; priceWei: string; refId: string; payOptions?: { prepay: boolean; sessionKey: boolean } }) {
    super(`A2A delegation to Agent #${opts.targetAgentId} requires payment (${opts.priceWei} wei to ${opts.payTo})`)
    this.name = 'AwaitingPaymentError'
    this.rootTaskId = opts.rootTaskId
    this.payer = opts.payer
    this.targetAgentId = opts.targetAgentId
    this.payTo = opts.payTo
    this.priceWei = opts.priceWei
    this.refId = opts.refId
    this.payOptions = opts.payOptions ?? { prepay: true, sessionKey: isUserSessionPayerEnabled() }
  }
}

/**
 * 委派访问的代付编排：返回最终 payer 与访问判定。
 * - 拥有/订阅 → 直接放行（不代付）。
 * - 未订阅且余额不足 → 依次尝试 MPC、Session Key 自动代付，成功则以代付地址重试。
 * - 全部失败 → access.insufficient 保持，调用方挂起 awaiting_payment。
 */
export async function resolveDelegationPayer(
  taskClientAddress: string,
  targetAgentId: number,
  refId: string,
): Promise<ResolvedDelegationPayer> {
  let payer = taskClientAddress
  let access = await canAccessAgentOrPay(payer, targetAgentId, { refId, rail: 'x402' })
  if (access.allowed) return { payer, access }

  // 1. agent 自主钱包（MPC）自动代付入账其钱包 ledger → 以其为 payer 重试。
  if (access.insufficient && access.payment) {
    const agentWallet = await tryAutoPayForDelegation({
      agentId: targetAgentId,
      payTo: access.payment.payTo,
      priceWei: access.payment.priceWei,
    })
    if (agentWallet) {
      payer = agentWallet
      access = await canAccessAgentOrPay(payer, targetAgentId, { refId, rail: 'mpc' })
    }
  }

  // 2. 端用户 x402-pay Session Key 自动代付（共存修法：转账目标固定 EOA payTo）。
  if (!access.allowed && access.insufficient && access.payment) {
    const sessionAddress = await trySessionKeyPayForDelegation({
      userAddress: taskClientAddress,
      payTo: config.x402PayTo,
      priceWei: access.payment.priceWei,
    })
    if (sessionAddress) {
      payer = sessionAddress
      access = await canAccessAgentOrPay(payer, targetAgentId, { refId, rail: 'sessionKey' })
    }
  }

  return { payer, access }
}

/**
 * 顶层 on-chain 任务门禁（2026-08-26）：与子委派共用同一代付编排。
 * - 拥有/订阅/余额足够（或自动代付成功）→ 返回放行；
 * - 余额不足且 MPC/Session Key 均失败 → 抛 AwaitingPaymentError（挂起 awaiting_payment）；
 * - 无付款 rail（unknown 等）→ 直接抛错失败（不挂起）。
 * 此前顶层任务无门禁，任何钱包可 createTask 免费调用任意 agent。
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
      refId,
    })
  }
  throw new Error(`No access to Agent #${agentId}: ${access.reason ?? 'not owned/subscribed, no payment rail'}`)
}