// ---------------------------------------------------------------------------
// Actora Gateway — A2A 按次支付凭证（session key 签名 → 链上 verify）
// ---------------------------------------------------------------------------
// 口径：保留 x402 的「402 challenge → 凭证 → verify」语义，只是把签名人从用户
// 手动操作换成**受花费策略约束的 session key**（Keel v1 模型）。
//
//   · 资金始终在用户的智能账户里，不预充值、不形成可透支余额；
//   · 网关用加密保存的 session key 签一笔 UserOp，提交上链后以收据成功作为
//     verify 通过；
//   · 链上 KeelSessionValidator + PolicyHook 的 Rule 是硬约束（单笔/周期金额、
//     次数、target 白名单），即使网关逻辑出错也无法超限支出。
//
// 币种：原生币按次要求收款方写进 policy 的 target 白名单；收款方动态变化时
// 必须用 ERC-20（target = token 合约，收款人在 transfer calldata 里）。
// ---------------------------------------------------------------------------

import type { Address, Hex } from 'viem'
import { getPool } from '../lib/db'
import { config } from '../config'
import { decryptApiKey } from '../lib/crypto'
import { AA_GAS, submitUserOp, type AaChain } from '../lib/aa-relay'
import {
  buildAgentSessionOp,
  erc20TransferCall,
  estimateKeelFees,
  keelTokenPaymasterFor,
  normalizeSessionPolicy,
} from '../lib/aa-keel'
import { log } from './chain-data-reader'

export interface SpendSession {
  accountAddress: string
  sessionId: string
  sessionKeyEnc: string
  validUntil: number
  /** KeelSessionValidator 副本槽位（v1） */
  slot: number
  moduleVersion: string
  /** 完整 SessionPolicy（须与 enable 时逐字节一致） */
  policy: unknown
}

/**
 * 读取 (subscriber, chain) 上已生效的按次支付 session。
 * 只认 `module_version='v1'`：v0（旧 session module）没有 slot，无法用 v1 validator
 * 定位，按 Keel 口径必须由用户重新授权一次。
 */
export async function loadSpendSession(
  subscriber: string,
  chain: string,
): Promise<SpendSession | null> {
  const { rows } = await getPool().query(
    `SELECT account_address, session_id, session_key_enc, valid_until,
            policy_json, slot, module_version
       FROM aa_spend_sessions
      WHERE subscriber = $1 AND chain = $2 AND status = 'enabled'
        AND module_version = 'v1'
        AND (valid_until = 0 OR valid_until > EXTRACT(EPOCH FROM NOW()))
      LIMIT 1`,
    [subscriber.toLowerCase(), chain],
  )
  const row = rows[0]
  if (!row) return null
  return {
    accountAddress: String(row.account_address),
    sessionId: String(row.session_id),
    sessionKeyEnc: String(row.session_key_enc),
    validUntil: Number(row.valid_until ?? 0),
    slot: Number(row.slot ?? 0),
    moduleVersion: String(row.module_version ?? 'v0'),
    policy: typeof row.policy_json === 'string' ? JSON.parse(row.policy_json) : row.policy_json,
  }
}

/**
 * 该 session 是否已授权 `token` 的 ERC-20 transfer：permission 的 targets 必须含
 * token 合约，且 tokenLimits 里有该 token 的正数上限。
 *
 * @returns 可用的单笔上限（多份权限取最小值）；未授权 → null。
 */
export function sessionTokenCap(policy: unknown, token: string): bigint | null {
  const want = token.toLowerCase()
  const permissions = (policy as { permissions?: unknown })?.permissions
  if (!Array.isArray(permissions)) return null

  let cap: bigint | null = null
  for (const perm of permissions) {
    const p = perm as { targets?: unknown; tokenLimits?: unknown }
    const targets = Array.isArray(p.targets) ? p.targets.map((t) => String(t).toLowerCase()) : []
    if (!targets.includes(want)) continue

    const limits = Array.isArray(p.tokenLimits) ? p.tokenLimits : []
    for (const limit of limits) {
      const l = limit as { token?: unknown; maxPerTx?: unknown }
      if (String(l.token ?? '').toLowerCase() !== want) continue
      let value: bigint
      try {
        value = BigInt(String(l.maxPerTx ?? '0'))
      } catch {
        continue
      }
      if (value <= 0n) continue
      cap = cap === null || value < cap ? value : cap
    }
  }
  return cap
}

export interface SessionPaymentResult {
  /** 链上转账凭证（x402 `X-PAYMENT` 等价物） */
  txHash: string | null
  userOpHash: string
  /** 付款方 = 用户智能账户 */
  payer: string
}

/**
 * 用 session key 支付一笔按次费用。
 *
 *   · `token` 传入 → ERC-20 `transfer(payee, amount)`，收款方可任意；
 *   · 不传 → 原生币转账（payee 必须在 policy 的 target 白名单内，链上强制）。
 *
 * 抛出异常 = 凭证未产生 / 未上链确认，调用方应拒绝访问并保留 402 语义。
 */
export async function payWithSessionKey(p: {
  subscriber: string
  chain: AaChain
  /** 收款方：agent owner */
  payee: string
  /** 金额（原生币 wei，或 ERC-20 最小单位） */
  amount: bigint
  /** ERC-20 合约地址；缺省为原生币 */
  token?: string | null
  /** 已加载的 session（避免调用方重复查库） */
  session?: SpendSession
  pollMs?: number
}): Promise<SessionPaymentResult> {
  const session = p.session ?? (await loadSpendSession(p.subscriber, p.chain))
  if (!session) throw new Error('no enabled v1 spend session')

  const sessionKey = decryptApiKey(session.sessionKeyEnc, config.masterEncryptionKey) as Hex
  const call = p.token
    ? erc20TransferCall(p.token as Address, p.payee as Address, p.amount)
    : { target: p.payee as Address, value: p.amount, data: '0x' as Hex }

  // gas 用稳定币由 token paymaster 垫付（用户无需自备原生币）；开启后 EntryPoint
  // 会按 maxFeePerGas × gas 上限预扣稳定币，postOp 退差。
  const paymaster = config.aaTokenPaymaster
    ? keelTokenPaymasterFor(p.chain, config.aaTokenPaymasterToken)
    : undefined

  const op = await buildAgentSessionOp({
    chain: p.chain,
    account: session.accountAddress as Address,
    // policy 必须与 enable 时逐字节一致，否则链上 commitment 失配（AA24）。
    policy: normalizeSessionPolicy(session.policy),
    slot: session.slot,
    call,
    sessionPrivateKey: sessionKey,
    gas: { ...AA_GAS, ...(await estimateKeelFees(p.chain)) },
    ...(paymaster ? { paymaster } : {}),
  })

  const result = await submitUserOp(op, { pollMs: p.pollMs ?? 150_000, chain: p.chain })
  if (result.status !== 'confirmed' || !result.receipt?.success) {
    throw new Error(`session payment not confirmed (status=${result.status}, op=${result.userOpHash})`)
  }
  const txHash = (result.receipt?.txHash ?? null) as string | null
  log.info(
    `[session-pay] paid ${p.amount} ${p.token ?? 'native'} on ${p.chain} → ${p.payee} ` +
      `(payer=${session.accountAddress}, tx=${txHash ?? result.userOpHash})`,
  )
  return { txHash, userOpHash: result.userOpHash, payer: session.accountAddress }
}
