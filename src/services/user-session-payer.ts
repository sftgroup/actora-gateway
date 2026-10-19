// ---------------------------------------------------------------------------
// Actora Gateway — User Session Key Auto-Pay（AItrader REQ-1）
// ---------------------------------------------------------------------------
// A2A 委派按次付费的端用户自动扣费路径：用户（task 客户端地址）余额不足时，若已授权
// x402-pay Session Key（仅允许向 Actora payTo 转账、纯 value、限额 maxPerTx/maxTotal、
// 可撤销），Gateway 经 infraX session-key 引擎自动代签转账 payTo → verifyAndCredit 幂等
// 入账 ledger（credit sender=sessionAddress）→ 调用方以 sessionAddress 为 payer 重试
// canAccessAgentOrPay 扣费放行。与预存路径并存。
//
// ⚠️ 依赖的 infraX session-key 引擎（projects/session-key，原 :3500）已于 2026-10-16
//    整体下线；旧域名 sk.0xainet.top 不再是 Keel 现役入口。生产应将
//    SESSION_KEY_SERVER_URL 置空（能力禁用、走人工付款），恢复需改用 Keel 自持
//    session key（https://keel.codes/v1/wallet/session/create）重新设计：
//   - 未配置 SESSION_KEY_SERVER_URL → isUserSessionPayerEnabled()=false，a2a-worker 走
//     现有人工付款（awaiting_payment），行为与现状一致（优雅降级）。
//   - 转账目标固定为 EOA payTo（config.x402PayTo）：x402-pay 模板禁止 calldata（纯 value
//     转账），无法触发 escrow 的 deposit()。因此 Session Key 只直转 EOA payTo，经 verify
//     路径①（native transfer）入账；人力预存走 escrow deposit 路径②，二者并存。
// ---------------------------------------------------------------------------

import { config } from '../config'
import { verifyAndCredit } from './x402'
import { log } from './chain-data-reader'

/** session-key 引擎返回的会话（字段与 @0xinfrax/session-key-core SessionKey 对齐）。 */
export interface UserX402PaySession {
  id: string
  userId: string
  chain: string
  sessionAddress: string
  validUntil: string
  permissions?: { contracts?: string[]; functions?: string[] }
  maxPerTx?: string
  maxTotal?: string
  totalSpent?: string
  status?: string
}

export function isUserSessionPayerEnabled(): boolean {
  // 兼容 escrow 金库（X402_ESCROW_ADDRESS 可配置）：Session Key 只直转 EOA payTo，
  // 经 verify native 路径入账；escrow deposit 路径支持人力预存，二者并存。
  return Boolean(config.sessionKeyServerUrl && config.x402PayTo)
}

/** 引擎统一请求：成功返回 body.data（缺省时返回 body），非 2xx 抛出。 */
async function engineRequest<T>(method: string, path: string, body?: unknown, timeoutMs = 15_000): Promise<T> {
  const headers: Record<string, string> = {}
  // Fastify 对 Content-Type: application/json + 空 body 返回 400 FST_ERR_CTP_EMPTY_JSON_BODY，
  // 因此仅在有 body 时设置该头（DELETE 撤销等无 body 请求必须省略，否则引擎拒绝）。
  if (body !== undefined) headers['Content-Type'] = 'application/json'
  if (config.sessionKeyApiToken) headers.Authorization = `Bearer ${config.sessionKeyApiToken}`
  const res = await fetch(`${config.sessionKeyServerUrl}${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeoutMs),
  })
  const json = await res.json().catch(() => ({}))
  if (!res.ok) {
    const msg = typeof (json as any)?.message === 'string' ? (json as any).message : `HTTP ${res.status}`
    throw new Error(`session-key engine ${msg}`)
  }
  return ((json as any).data ?? json) as T
}

/**
 * 解析用户当前 active 的 x402-pay Session Key：链=配置链（内部测试链）、status=active、
 * 合约白名单覆盖 payTo、无 calldata 权限（纯 value 转账）、未过期。任一不满足返回 null。
 */
export async function resolveUserX402PaySession(userAddress: string): Promise<UserX402PaySession | null> {
  try {
    const data = await engineRequest<{ sessions: UserX402PaySession[] }>(
      'GET',
      `/api/v1/sessions?user=${encodeURIComponent(userAddress)}&chain=${config.sessionKeyChain}&status=active`,
    )
    const sessions = Array.isArray(data?.sessions) ? data.sessions : []
    const payTo = config.x402PayTo.toLowerCase()
    for (const s of sessions) {
      const contracts = (s.permissions?.contracts ?? []).map((c: string) => c.toLowerCase())
      const funcs = s.permissions?.functions ?? []
      const isX402Pay = contracts.includes(payTo) && (!funcs || funcs.length === 0)
      if (!isX402Pay) continue
      if (new Date(s.validUntil).getTime() <= Date.now()) continue
      return s
    }
    return null
  } catch (err: any) {
    log.warn(`[user-session-payer] resolve session failed: ${err.message}`)
    return null
  }
}

/**
 * Session Key 自动代付：引擎代签 sessionAddress 向 payTo 转账 priceWei → verifyAndCredit
 * 幂等入账 ledger（credit sender=sessionAddress）。成功返回 sessionAddress（调用方以其为
 * payer 重试 canAccessAgentOrPay 放行）；失败（未启用/无会话/限额耗尽/链上失败/引擎不可达）
 * 返回 null，worker 走人工付款 awaiting_payment —— 不静默失败。
 */
export async function trySessionKeyPayForDelegation(params: {
  userAddress: string
  payTo: string
  priceWei: string
}): Promise<string | null> {
  if (!isUserSessionPayerEnabled()) return null
  try {
    const session = await resolveUserX402PaySession(params.userAddress)
    if (!session) return null

    const result = await engineRequest<{ txHash: string; status?: string }>('POST', '/api/v1/execute', {
      sessionId: session.id,
      chain: config.sessionKeyChain,
      to: params.payTo,
      data: '0x',
      value: params.priceWei,
    }, 90_000)
    if (!result?.txHash) throw new Error('session-key execute returned no txHash')
    if (result.status && result.status !== 'success') {
      throw new Error(`session-key execute failed: ${result.status}`)
    }

    const credited = await verifyAndCredit(result.txHash, config.sessionKeyChain as any)
    if (credited === null) throw new Error('session-key payment tx not credited by verify')

    log.info(
      `[user-session-payer] user ${params.userAddress.slice(0, 10)} auto-paid ${params.priceWei} wei → ${params.payTo} ` +
      `via session ${session.id} (tx=${result.txHash}, credited=${credited}, payer=${session.sessionAddress})`,
    )
    return session.sessionAddress
  } catch (err: any) {
    log.warn(`[user-session-payer] auto-pay failed: ${err.message}`)
    return null
  }
}

/**
 * 撤销用户当前 active 的 x402-pay Session Key，并在引擎支持时把 sessionAddress 剩余
 * 原生余额退回 owner 主地址。引擎撤销接口：DELETE /api/v1/sessions/:id。
 *
 * 终结能力受 infraX 交付状态约束：config.sessionKeyBalanceReturn=false 时只做撤销、不
 * 断言退回（余额仍停留在 sessionAddress 托管锁定中），返回 refund=null；为 true 时透传
 * 引擎返回的 refundAmount/refundTxHash。
 *
 * 返回 null 表示无可撤销会话或引擎不可达（调用方以 4xx 兜底）；否则返回撤销结果。
 */
export async function revokeUserX402PaySession(
  userAddress: string,
): Promise<{ revoked: boolean; refundAmount?: string; refundTxHash?: string } | null> {
  if (!isUserSessionPayerEnabled()) return null
  const session = await resolveUserX402PaySession(userAddress)
  if (!session) return null
  try {
    const result = await engineRequest<{
      revoked?: boolean | string
      status?: string
      refundAmount?: string
      refundTxHash?: string
    }>('DELETE', `/api/v1/sessions/${encodeURIComponent(session.id)}`, undefined, 30_000)
    const revoked = Boolean(result?.revoked ?? result?.status === 'revoked')
    if (!revoked) throw new Error('session-key revoke did not report revoked')
    log.info(
      `[user-session-payer] revoked session ${session.id} for user ${userAddress.slice(0, 10)} ` +
      `(refund=${result?.refundAmount ?? 'n/a'}, tx=${result?.refundTxHash ?? 'n/a'})`,
    )
    return {
      revoked,
      ...(result?.refundAmount ? { refundAmount: result.refundAmount } : {}),
      ...(result?.refundTxHash ? { refundTxHash: result.refundTxHash } : {}),
    }
  } catch (err: any) {
    log.warn(`[user-session-payer] revoke failed: ${err.message}`)
    return null
  }
}
