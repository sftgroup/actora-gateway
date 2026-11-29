// ---------------------------------------------------------------------------
// Actora Gateway — 统一的「能否调用该 agent」判定（共享入口）
// ---------------------------------------------------------------------------
// 此前 /agent/runs 与 /sessions/:id/tasks 各自写了一份判权 + 响应映射，口径容易
// 漂移（前者未订阅时回 402 引导按次付费，后者直接 403）。这里收敛成一次判定，
// 路由只负责把结果映射成 HTTP：
//
//   ① 平台侧调用权 / owner / 订阅（resolveAgentAccess，内部含 entitlements）
//   ② 未命中 → canAccessAgentOrPay 给出 402 付款要求（不代付）
//   ③ 收款地址未配置（payout_address）→ 409，且**不生成 402**
//
// 返回结构带 `status`，调用方直接 `res.status(auth.status).json(...)`。
// ---------------------------------------------------------------------------

import type { ChainKey } from './chain-config'
import { resolveAgentAccess } from './agent-access'
import type { PerCallPayment } from './agent-access-pay'
import { isFreeAgent } from './free-agent'
import { agentPayGatePort, entitlementPort, freeQuotaPort } from '../shared/contracts'
import type { AgentAuthorizationPort } from '../shared/contracts'

export type AgentCallStatus = 402 | 403 | 409

export interface AgentCallAuthorization {
  allowed: boolean
  /** 判定所用链：放行时为放行链；未放行时为首条候选链（供取上下文保持一致）。 */
  chain: ChainKey
  /** 未放行时的建议 HTTP 状态码。 */
  status?: AgentCallStatus
  code?: string
  reason?: string
  /** 402：付款要求（USDC 收款方 / 金额 / 代币信息，见 PerCallPayment）。 */
  payment?: PerCallPayment
}

export interface AuthorizeAgentCallOptions {
  /**
   * 未订阅时是否允许走按次付费（402）。
   * `/agent/runs` 为 true；工单类（chat-tasks）与编排内部判定为 false → 403。
   */
  allowPay?: boolean
  /** 已解析的链（调用方若已算过可传入，避免重复解析）。 */
  chain?: ChainKey
  /** 按次付费的幂等引用（同一任务重试不重复付款）。 */
  refId?: string
}

const NO_ACCESS = 'No subscription access to this agent'

/**
 * 判定 `subject` 能否调用 `agentId`，并在需要时给出 402 / 403 / 409 的响应要素。
 * `subject` 为空或 'unknown' 时一律拒绝（不产生 402，也不会静默放行）。
 */
export async function authorizeAgentCall(
  subject: string,
  agentId: number,
  opts: AuthorizeAgentCallOptions = {},
): Promise<AgentCallAuthorization> {
  // 显式链时只判该链；缺省走多链候选解析（两参数调用，保持既有调用方约定）。
  const access = opts.chain
    ? await resolveAgentAccess(subject, agentId, opts.chain)
    : await resolveAgentAccess(subject, agentId)
  if (access.granted) return { allowed: true, chain: access.chain }

  // L0 免费口径：没有活跃订阅计划、也没有按次价的 Agent，登录与否都应放行。
  // 付费 Agent 不受影响（有任一付费口径 → isFreeAgent=false，继续走后面的判定）。
  if (await isFreeAgent(agentId, access.chain)) {
    return { allowed: true, chain: access.chain }
  }

  // 078：首次访问且 agent 声明了免费额度 → 自动发放（每主体仅一次），再判定一次。
  const quotaChain = agentId < 0 ? 'central' : access.chain
  if (await freeQuotaPort().tryAutoGrant(subject, agentId, quotaChain)) {
    if (await entitlementPort().hasActive(subject, agentId, quotaChain)) {
      return { allowed: true, chain: access.chain }
    }
  }

  // 不允许按次付费 → 直接无权限。
  if (!opts.allowPay) {
    return { allowed: false, chain: access.chain, status: 403, code: 'AGENT_ACCESS_DENIED', reason: NO_ACCESS }
  }

  const pay = await agentPayGatePort().canAccessOrPay(subject, agentId, { chain: access.chain, refId: opts.refId })
  if (pay.allowed) return { allowed: true, chain: access.chain }

  // 收款地址未配置：明确 409，**不得**退化成 402（否则等于引导用户往平台账户打钱）。
  if (pay.spendCode === 'PAYOUT_NOT_CONFIGURED') {
    return {
      allowed: false,
      chain: access.chain,
      status: 409,
      code: 'PAYOUT_NOT_CONFIGURED',
      reason: pay.reason ?? 'Agent 未配置收款地址（payout_address）',
    }
  }

  if (pay.payment) {
    return {
      allowed: false,
      chain: access.chain,
      status: 402,
      code: pay.spendCode ?? 'PAYMENT_REQUIRED',
      reason: pay.reason ?? 'Payment required',
      payment: pay.payment,
    }
  }

  return {
    allowed: false,
    chain: access.chain,
    status: 403,
    code: pay.spendCode ?? 'AGENT_ACCESS_DENIED',
    reason: pay.reason ?? NO_ACCESS,
  }
}

/** G3 → G2：统一判权入口（路由只负责把结果映射成 HTTP）。 */
export const agentAuthorizationPort: AgentAuthorizationPort = { authorize: authorizeAgentCall }
