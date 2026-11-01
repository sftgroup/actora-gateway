// ---------------------------------------------------------------------------
// Actora Gateway — A2A 委派访问边界（按次调用：x402 402 + 凭证 + verify）
// ---------------------------------------------------------------------------
// 口径（2026-10-22 修正）：**保留 x402 的 402 + 凭证 + verify 语义**，签名人从
// 用户手动操作换成受花费策略约束的 session key。
//
//   canAccessAgentOrPay(sub, agentId)
//     ① 拥有 / 订阅 → 放行（mode='subscription'），不扣费；
//     ② 未授权 → 返回 payment 要求（payTo / priceWei），由调用方回 402 / 挂起；
//     ③ 已有 session 授权 → 网关用它签一笔转账（凭证）并 verify 上链成功 → 放行。
//
// 不预充值、不记余额：资金始终在用户智能账户；session module 的链上权限
// （单笔 / 周期 / 次数）是硬上限，authorizeSpend 是网关侧的前置校验与审计。
// 幂等：同一 (payer, agent_id, ref_id) 已有支付记录 → 直接放行，不重复付款。
// ---------------------------------------------------------------------------

import { randomUUID } from 'node:crypto'
import { getPool } from '../lib/db'
import { accountLockKey, withAccountLock } from '../lib/account-lock'
import { canAccessAgent } from './agent-access'
import { config } from '../config'
import { paymentsService } from './payments'
import { log } from './chain-data-reader'
import { type PaymentRail } from './a2a-pay-log'
import { authorizeSpend, isSpendPolicyEnabled, recordSpendEvent } from './spend-policy'
import { parseAgentChain } from './agent-chain'
import { loadSpendSession, payWithSessionKey, sessionTokenCap } from './session-pay'
import { resolveAgentPayee } from './agent-payout'
import { resolvePerCallUsdCents, usdCentsToTokenUnits } from './per-call-price'
import { keelUsdcFor } from '../lib/aa-keel'

/** 按次 402 载荷：结算资产固定为 USDC（082 口径）。 */
export interface PerCallPayment {
  payTo: string
  /** USDC 最小单位（沿用旧字段名，兼容既有 402 消费方）。 */
  priceWei: string
  /** USDC 合约地址（小写）。 */
  token: string
  tokenSymbol: 'USDC'
  tokenDecimals: number
  /** 权威单价（美元美分），与计划定价同一单位。 */
  priceUsdCents: number
  network?: string
}

export interface A2AAccessResult {
  allowed: boolean
  /** 'subscription' | 'pay-per-call' | 'denied' */
  mode: 'subscription' | 'pay-per-call' | 'denied'
  /** 按次调用时本次支付金额（否则 0）。 */
  amountWei: string
  /** 需要付款 / 超限 / 待审批时为 true（前端据此渲染 402 授权或审批引导）。 */
  insufficient?: boolean
  /** 按次调用的收款方与单价（USDC，见 PerCallPayment）。 */
  payment?: PerCallPayment
  reason?: string
  /** 花费策略判定码（SpendDecisionCode，或 NO_SESSION_AUTH）。 */
  spendCode?: string
  /** 待人工审批时的队列 id。 */
  approvalId?: number
  /** 本次付款的链上凭证（txHash / userOpHash），供审计与对账。 */
  credential?: { txHash: string | null; userOpHash: string }
}

function denied(reason: string): A2AAccessResult {
  return { allowed: false, mode: 'denied', amountWei: '0', reason }
}

/** 同一 (payer, agent, ref) 已付款 → 重放直接放行（任务重试不重复付款）。 */
async function hasRecordedPayment(payer: string, agentId: number, refId: string): Promise<boolean> {
  const { rows } = await getPool().query(
    `SELECT 1 FROM a2a_pay_log
      WHERE payer = $1 AND agent_id = $2 AND ref_id = $3 AND rail <> '__pending__'
      LIMIT 1`,
    [payer, agentId, refId],
  )
  return rows.length > 0
}

/**
 * A2A 委派访问边界：拥有/订阅 放行；否则用受策略约束的 session key 支付一笔
 * （x402 凭证）并 verify 后放行。
 * @param opts.chain 结算链（缺省 config.sessionKeyChain）
 */
export async function canAccessAgentOrPay(
  subscriber: string,
  agentId: number,
  opts?: { refId?: string; rail?: PaymentRail; chain?: string },
): Promise<A2AAccessResult> {
  const sub = (subscriber || '').toLowerCase()
  if (!sub || sub === 'unknown') return denied('unknown subscriber')

  // 1. 拥有/订阅 → 放行，不扣费。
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

  // 2. 解析 402 challenge 的价格与收款方（082：单价 = 美元美分，结算 = USDC）。
  //    收款方 = agents.payout_address（**直达开发者**，平台不代收）。未配置则
  //    不生成 402 —— 宁可拒绝，也不把钱收进平台账户再二次出金。自营（负 ID）
  //    agent 例外：收款进平台自己的钱包（卖自家产品的收入）。
  const rawChain = opts?.chain ?? config.sessionKeyChain
  const chain = parseAgentChain(rawChain)
  if (!chain) return denied(`不支持的结算链：${rawChain}`)

  // 单价只认开发者定价：没有美元按次价 = 不开放按次调用（无全局兜底）。
  const priceUsdCents = await resolvePerCallUsdCents(agentId, chain)
  if (priceUsdCents === null) {
    return {
      allowed: false,
      mode: 'denied',
      amountWei: '0',
      reason: `Agent #${agentId} 未设置按次价（需开发者按 USDC 定价）`,
      spendCode: 'PER_CALL_PRICE_NOT_CONFIGURED',
    }
  }

  let usdc: { address: string; decimals: number; symbol: 'USDC' }
  try {
    usdc = keelUsdcFor(chain)
  } catch (err) {
    log.warn(`canAccessAgentOrPay: USDC not configured on ${chain}: ${(err as Error).message}`)
    return denied(`链 ${chain} 未配置 USDC 结算资产`)
  }
  const amount = usdCentsToTokenUnits(priceUsdCents, usdc.decimals)

  const payout = await resolveAgentPayee(agentId, chain)
  if (!payout) {
    return {
      allowed: false,
      mode: 'denied',
      amountWei: '0',
      reason: `Agent #${agentId} 未配置收款地址（payout_address）`,
      spendCode: 'PAYOUT_NOT_CONFIGURED',
    }
  }
  const payee = payout.payTo

  const payment: PerCallPayment = {
    payTo: payee,
    priceWei: amount.toString(),
    token: usdc.address,
    tokenSymbol: usdc.symbol,
    tokenDecimals: usdc.decimals,
    priceUsdCents,
  }

  // 3. 幂等：同一 ref 已付过 → 放行（不再签第二笔）。
  const refId = String(opts?.refId ?? `a2a:${randomUUID()}`)
  const rail: PaymentRail = opts?.rail ?? 'sessionKey'
  const alreadyPaid = await hasRecordedPayment(sub, agentId, refId).catch(() => false)
  if (alreadyPaid) return { allowed: true, mode: 'pay-per-call', amountWei: '0', payment }

  // 4. 同一智能账户的签发与记账必须串行：并发签发会撞 EntryPoint nonce
  //    （后一笔被 bundler 拒绝），authorizeSpend 的「读用量 → 记账」也存在
  //    TOCTOU（并发下两个请求同时通过次数/额度校验）。
  return withAccountLock(accountLockKey(sub, chain), async () => {
    // 锁内重查幂等：等锁期间同一 ref 可能已被另一个请求付掉。
    if (await hasRecordedPayment(sub, agentId, refId).catch(() => false)) {
      return { allowed: true, mode: 'pay-per-call', amountWei: '0', payment }
    }

    // 4.1 必须有 enabled 的按次支付 session —— 否则就是「未授权」，返回 402 要求。
    if (!isSpendPolicyEnabled()) {
      return {
        allowed: false, mode: 'denied', amountWei: '0', insufficient: true, payment,
        reason: '按次付费未启用（SPEND_POLICY_ENABLED=false）', spendCode: 'POLICY_DISABLED',
      }
    }
    let session = null
    try {
      session = await loadSpendSession(sub, chain)
    } catch (err) {
      log.warn(`canAccessAgentOrPay: load spend session failed: ${(err as Error).message}`)
      return denied('session 授权读取失败')
    }
    if (!session) {
      return {
        allowed: false, mode: 'denied', amountWei: '0', insufficient: true, payment,
        reason: '未授权：请先创建受花费策略约束的 session key', spendCode: 'NO_SESSION_AUTH',
      }
    }

    // 4.2 session 的链上权限必须覆盖 USDC transfer（tokenCap），否则链上校验必拒。
    //     先自查可给出可操作的错误码，避免走到链上才以「凭证未确认」失败。
    const tokenCap = sessionTokenCap(session.policy, usdc.address)
    if (tokenCap === null) {
      return {
        allowed: false, mode: 'denied', amountWei: '0', insufficient: true, payment,
        reason: '当前 session 未授权 USDC 按次支付，请重新授权（tokenCaps 需包含 USDC）',
        spendCode: 'PER_CALL_TOKEN_NOT_AUTHORIZED',
      }
    }
    if (amount > tokenCap) {
      return {
        allowed: false, mode: 'denied', amountWei: '0', insufficient: true, payment,
        reason: `本次 ${usdc.symbol} 金额超过会话授权上限（${tokenCap.toString()}）`,
        spendCode: 'PER_CALL_TOKEN_CAP_EXCEEDED',
      }
    }

    // 5. 策略前置校验（网关侧；链上 session 权限仍是最终硬约束）。
    let gate
    try {
      gate = await authorizeSpend(sub, {
        chain,
        target: payee,
        amountWei: amount.toString(),
        token: usdc.address,
        refId,
        targetAgentId: agentId,
        rail: 'sessionKey',
      })
    } catch (err) {
      log.warn(`canAccessAgentOrPay: spend gate failed: ${(err as Error).message}`)
      return denied('花费策略校验不可用')
    }
    if (!gate.allow) {
      log.warn(`A2A pay-per-call denied: sub=${sub} agent=${agentId} code=${gate.code} ${gate.reason}`)
      return {
        allowed: false, mode: 'denied', amountWei: '0', insufficient: true, payment,
        reason: gate.reason, spendCode: gate.code,
        ...(gate.approvalId ? { approvalId: gate.approvalId } : {}),
      }
    }

    // 6. 凭证：session key 签一笔 USDC transfer → 上链 verify（收据成功才算数）。
    let paid
    try {
      paid = await payWithSessionKey({
        subscriber: sub,
        chain,
        payee,
        amount,
        token: usdc.address,
        session,
      })
    } catch (err) {
      log.warn(`A2A pay-per-call payment failed: sub=${sub} agent=${agentId}: ${(err as Error).message}`)
      return {
        allowed: false, mode: 'denied', amountWei: '0', insufficient: true, payment,
        reason: '支付凭证未确认，请稍后重试', spendCode: 'PAYMENT_FAILED',
      }
    }

    // 7. 审计流水（按 ref / tx 幂等）。
    await getPool().query(
      `INSERT INTO a2a_pay_log (payer, agent_id, amount_wei, ref_id, rail, token)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (payer, agent_id, ref_id) DO NOTHING`,
      [sub, agentId, amount.toString(), refId, rail, usdc.address],
    ).catch((err) => log.warn(`canAccessAgentOrPay: a2a_pay_log insert failed: ${(err as Error).message}`))

    await recordSpendEvent({
      subscriber: sub,
      chain,
      target: payee,
      amountWei: amount.toString(),
      token: usdc.address,
      rail: 'sessionKey',
      refId,
      txHash: paid.txHash,
      decision: gate.code === 'APPROVED_BY_USER' ? 'approved' : 'allow',
    }).catch((err) => log.warn(`canAccessAgentOrPay: spend event failed: ${(err as Error).message}`))

    log.info(
      `A2A pay-per-call paid: sub=${sub} agent=${agentId} payee=${payee} amount=${amount.toString()} ` +
        `${usdc.symbol} ($${(priceUsdCents / 100).toFixed(2)}, ref=${refId}, ` +
        `tx=${paid.txHash ?? paid.userOpHash}, code=${gate.code})`,
    )
    return {
      allowed: true,
      mode: 'pay-per-call',
      amountWei: amount.toString(),
      payment,
      credential: { txHash: paid.txHash, userOpHash: paid.userOpHash },
    }
  })
}
