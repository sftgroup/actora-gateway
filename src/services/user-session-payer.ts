// ---------------------------------------------------------------------------
// AgentX Gateway — User Session Key Auto-Pay（AItrader REQ-1）
// ---------------------------------------------------------------------------
// A2A 委派按次付费的端用户自动扣费路径：用户（task 客户端地址）余额不足时，若已授权
// x402-pay Session Key（仅允许向 AgentX payTo 转账、纯 value、限额 maxPerTx/maxTotal、
// 可撤销），Gateway 经 infraX session-key 引擎自动代签转账 payTo → verifyAndCredit 幂等
// 入账 ledger（credit sender=sessionAddress）→ 调用方以 sessionAddress 为 payer 重试
// canAccessAgentOrPay 扣费放行。与预存/agent 自主钱包（MPC）路径并存。
//
// 依赖 infraX session-key 引擎（projects/session-key，:3500 / rpc-gw.0xainet.top）：
//   - 未配置 SESSION_KEY_SERVER_URL → isUserSessionPayerEnabled()=false，a2a-worker 走
//     现有人工付款（awaiting_payment），行为与现状一致（优雅降级）。
//   - 转账目标固定为 EOA payTo（config.x402PayTo）：x402-pay 模板禁止 calldata（纯 value
//     转账），无法触发 escrow 的 deposit()。因此 Session Key 只直转 EOA payTo，经 verify
//     路径①（native transfer）入账；他人力预存/MPC 走 escrow deposit 路径②，二者并存。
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
  // 经 verify native 路径入账；escrow deposit 路径支持人力预存/MPC，二者并存。
  return Boolean(config.sessionKeyServerUrl && config.x402PayTo)
}

/** 引擎统一请求：成功返回 body.data（缺省时返回 body），非 2xx 抛出。 */
async function engineRequest<T>(method: string, path: string, body?: unknown, timeoutMs = 15_000): Promise<T> {
  const res = await fetch(`${config.sessionKeyServerUrl}${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(config.sessionKeyApiToken ? { Authorization: `Bearer ${config.sessionKeyApiToken}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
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
 * 解析用户当前 active 的 x402-pay Session Key：链=配置链（oxachain）、status=active、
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
