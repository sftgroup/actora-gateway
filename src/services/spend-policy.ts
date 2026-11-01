// ---------------------------------------------------------------------------
// Actora Gateway — Agent 花费策略（P6.2 / WS8）
// ---------------------------------------------------------------------------
// 口径（2026-10-22 固化）：**不造轮子**。策略以 MetaMask Gator（Delegation
// Framework）的现成 caveat enforcer 为强制层，本模块只做三件事：
//
//   ① 业务策略 → caveat 组合的**映射**（`toGatorCaveats`）；
//   ② 平台侧缺口：**跨链聚合**额度 + **订阅感知**放行（on-chain caveat 做不到）；
//   ③ 超额 → **人工审批队列**（`spend_approvals`），放行前必须被消费一次。
//
// ERC-7715 授权由外部钱包（MetaMask Smart Accounts / Gator）完成，Keel 只承接
// 授权后的 UserOp 广播；本平台**不**实现 7715 provider、不弹授权窗、不调用
// `redeemDelegations`。因此这里产出的是 caveat 组合描述（enforcer + terms +
// args），供外部钱包建 grant 时直接使用；平台自身在**每次自动代付前**用同一份
// 策略做离线校验（`evaluateSpend`），保证「超限拒绝」不依赖外部钱包是否可用。
//
// 金额一律以 decimal string（wei）传输，避免 JS number 精度丢失；链上 terms 用
// viem ABI 编码，enforcer 名称与 MetaMask Delegation Framework 保持一致。
// ---------------------------------------------------------------------------

import { encodeAbiParameters, isAddress, type Address, type Hex } from 'viem'
import { config } from '../config'
import { getPool } from '../lib/db'
import { log } from './chain-data-reader'

/** 策略适用的链（与订阅 / AA 链白名单一致）。 */
export const SPEND_CHAINS = ['bsc', 'ethereum', 'base'] as const
export type SpendChain = (typeof SPEND_CHAINS)[number]

/** 花费轨道：sessionKey = A2A 自动代付；x402 = 充值；chain = 链上订阅。 */
export type SpendRail = 'sessionKey' | 'x402' | 'chain'

/** Gator 现成 enforcer（名称与 MetaMask Delegation Framework 一致）。 */
export const GATOR_ENFORCERS = {
  AllowedTargets: 'AllowedTargetsEnforcer',
  NativeTokenPeriodTransfer: 'NativeTokenPeriodTransferEnforcer',
  ERC20PeriodTransfer: 'ERC20PeriodTransferEnforcer',
  Timestamp: 'TimestampEnforcer',
  LimitedCalls: 'LimitedCallsEnforcer',
  ValueLte: 'ValueLteEnforcer',
} as const

export class SpendPolicyError extends Error {
  status: number
  code: string
  constructor(status: number, code: string, message: string) {
    super(message)
    this.name = 'SpendPolicyError'
    this.status = status
    this.code = code
  }
}

/** 单币种周期限额（ERC-20 计划；映射到 ERC20PeriodTransferEnforcer）。 */
export interface TokenPeriodCap {
  chain: SpendChain
  token: Address
  periodAmountWei: string
  periodSeconds: number
}

/**
 * 业务策略（规范形态，落 `spend_policies.policy`）。
 *   · maxPerTxWei   单笔上限（三链共用一个口径，跨链聚合时不放大）；
 *   · periodLimitWei 周期内**跨链合计**上限；
 *   · maxCalls      周期内调用次数上限（0 = 不限）；
 *   · allowedTargets 链 → 允许的收款地址（空数组 = 该链不限制）；
 *   · approvalAboveWei > 0 时，超过该额度的单笔需人工审批；
 *   · validUntil    unix 秒（0 = 不过期）。
 */
export interface SpendPolicy {
  version: 1
  maxPerTxWei: string
  periodSeconds: number
  periodLimitWei: string
  maxCalls: number
  allowedTargets: Record<string, string[]>
  tokenCaps: TokenPeriodCap[]
  skipWhenSubscribed: boolean
  approvalAboveWei: string
  validUntil: number
}

export const DEFAULT_SPEND_POLICY: SpendPolicy = {
  version: 1,
  maxPerTxWei: '5000000000000000', // 0.005 native（与业务按次价一致）
  periodSeconds: 86_400,
  periodLimitWei: '50000000000000000', // 0.05 native / 天
  maxCalls: 20,
  allowedTargets: {},
  tokenCaps: [],
  skipWhenSubscribed: true,
  approvalAboveWei: '0',
  validUntil: 0,
}

/** Gator caveat 描述（enforcer 合约地址由部署环境的 Delegation Framework 地址表解析）。 */
export interface GatorCaveat {
  enforcer: string
  terms: Hex
  args: Hex
  /** 人类可读用途（写入 grant 说明 / 前端展示） */
  description: string
}

const MAX_WEI = (1n << 256n) - 1n
const MAX_ALLOWED_TARGETS = 32
const MIN_PERIOD_SECONDS = 60
const MAX_PERIOD_SECONDS = 30 * 86_400

function parseWei(raw: unknown, field: string): bigint {
  const text = typeof raw === 'bigint' ? raw.toString() : String(raw ?? '').trim()
  if (!/^\d+$/.test(text)) {
    throw new SpendPolicyError(400, 'INVALID_POLICY', `${field} 必须是非负十进制整数字符串（wei）`)
  }
  const value = BigInt(text)
  if (value > MAX_WEI) {
    throw new SpendPolicyError(400, 'INVALID_POLICY', `${field} 超出 uint256 范围`)
  }
  return value
}

function parseInteger(raw: unknown, field: string, min: number, max: number): number {
  const n = typeof raw === 'number' ? raw : Number(String(raw ?? '').trim())
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new SpendPolicyError(400, 'INVALID_POLICY', `${field} 必须是 ${min}..${max} 之间的整数`)
  }
  return n
}

function parseChainKey(raw: unknown, field: string): SpendChain {
  const key = String(raw ?? '').trim().toLowerCase()
  if (!(SPEND_CHAINS as readonly string[]).includes(key)) {
    throw new SpendPolicyError(400, 'INVALID_POLICY', `${field} 必须是 ${SPEND_CHAINS.join(' / ')}`)
  }
  return key as SpendChain
}

/** 校验并归一化业务策略；任何非法字段抛 400（绝不静默取默认值）。 */
export function normalizeSpendPolicy(raw: unknown): SpendPolicy {
  if (!raw || typeof raw !== 'object') {
    throw new SpendPolicyError(400, 'INVALID_POLICY', 'policy 必须是对象')
  }
  const input = raw as Record<string, unknown>
  if (input.version !== undefined && Number(input.version) !== 1) {
    throw new SpendPolicyError(400, 'INVALID_POLICY', 'policy.version 仅支持 1')
  }

  const maxPerTxWei = parseWei(input.maxPerTxWei ?? DEFAULT_SPEND_POLICY.maxPerTxWei, 'maxPerTxWei')
  const periodLimitWei = parseWei(input.periodLimitWei ?? DEFAULT_SPEND_POLICY.periodLimitWei, 'periodLimitWei')
  const periodSeconds = parseInteger(
    input.periodSeconds ?? DEFAULT_SPEND_POLICY.periodSeconds,
    'periodSeconds',
    MIN_PERIOD_SECONDS,
    MAX_PERIOD_SECONDS,
  )
  const maxCalls = parseInteger(input.maxCalls ?? DEFAULT_SPEND_POLICY.maxCalls, 'maxCalls', 0, 10_000)
  const approvalAboveWei = parseWei(input.approvalAboveWei ?? DEFAULT_SPEND_POLICY.approvalAboveWei, 'approvalAboveWei')
  const validUntil = parseInteger(input.validUntil ?? 0, 'validUntil', 0, Number.MAX_SAFE_INTEGER)

  // 单笔上限不能高于周期上限：否则周期约束永远先触发，策略自相矛盾。
  if (periodLimitWei > 0n && maxPerTxWei > periodLimitWei) {
    throw new SpendPolicyError(400, 'INVALID_POLICY', 'maxPerTxWei 不能大于 periodLimitWei')
  }

  const allowedTargets: Record<string, string[]> = {}
  const rawTargets = input.allowedTargets
  if (rawTargets !== undefined && rawTargets !== null) {
    if (typeof rawTargets !== 'object' || Array.isArray(rawTargets)) {
      throw new SpendPolicyError(400, 'INVALID_POLICY', 'allowedTargets 必须是「链 → 地址数组」对象')
    }
    for (const [rawChain, rawList] of Object.entries(rawTargets as Record<string, unknown>)) {
      const chain = parseChainKey(rawChain, 'allowedTargets 的键')
      if (!Array.isArray(rawList)) {
        throw new SpendPolicyError(400, 'INVALID_POLICY', `allowedTargets.${chain} 必须是地址数组`)
      }
      if (rawList.length > MAX_ALLOWED_TARGETS) {
        throw new SpendPolicyError(400, 'INVALID_POLICY', `allowedTargets.${chain} 最多 ${MAX_ALLOWED_TARGETS} 个地址`)
      }
      const list = rawList.map((t) => String(t ?? '').trim())
      if (list.some((t) => !isAddress(t, { strict: false }))) {
        throw new SpendPolicyError(400, 'INVALID_POLICY', `allowedTargets.${chain} 含非法地址`)
      }
      allowedTargets[chain] = list.map((t) => t.toLowerCase())
    }
  }

  const tokenCaps: TokenPeriodCap[] = []
  const rawCaps = input.tokenCaps
  if (rawCaps !== undefined && rawCaps !== null) {
    if (!Array.isArray(rawCaps)) {
      throw new SpendPolicyError(400, 'INVALID_POLICY', 'tokenCaps 必须是数组')
    }
    for (const [i, item] of rawCaps.entries()) {
      if (!item || typeof item !== 'object') {
        throw new SpendPolicyError(400, 'INVALID_POLICY', `tokenCaps[${i}] 必须是对象`)
      }
      const cap = item as Record<string, unknown>
      const token = String(cap.token ?? '').trim()
      if (!isAddress(token, { strict: false })) {
        throw new SpendPolicyError(400, 'INVALID_POLICY', `tokenCaps[${i}].token 非法`)
      }
      tokenCaps.push({
        chain: parseChainKey(cap.chain, `tokenCaps[${i}].chain`),
        token: token.toLowerCase() as Address,
        periodAmountWei: parseWei(cap.periodAmountWei, `tokenCaps[${i}].periodAmountWei`).toString(),
        periodSeconds: parseInteger(cap.periodSeconds, `tokenCaps[${i}].periodSeconds`, MIN_PERIOD_SECONDS, MAX_PERIOD_SECONDS),
      })
    }
  }

  return {
    version: 1,
    maxPerTxWei: maxPerTxWei.toString(),
    periodSeconds,
    periodLimitWei: periodLimitWei.toString(),
    maxCalls,
    allowedTargets,
    tokenCaps,
    skipWhenSubscribed: input.skipWhenSubscribed === undefined ? true : Boolean(input.skipWhenSubscribed),
    approvalAboveWei: approvalAboveWei.toString(),
    validUntil,
  }
}

/**
 * 业务策略 → Gator caveat 组合（ERC-7710 grant 直接可用）。
 *
 * 映射口径：
 *   · 单笔上限            → ValueLteEnforcer(terms = encode(uint256 maxValue))
 *   · 周期跨链合计上限    → NativeTokenPeriodTransferEnforcer(periodAmount/periodDuration/startDate)
 *   · 次数上限            → LimitedCallsEnforcer(encode(uint256 limit))
 *   · 到期时间            → TimestampEnforcer(encode(uint128 threshold), args=0x00 表示「早于」)
 *   · 收款目标白名单      → AllowedTargetsEnforcer(encode(address[]))
 *   · ERC-20 周期限额     → ERC20PeriodTransferEnforcer(periodAmount/periodDuration/startDate)
 *
 * `startDate` 取调用时刻（Gator 语义：窗口从 grant 生效时开始计）。
 */
export function toGatorCaveats(policy: SpendPolicy, chain: SpendChain, nowSec = Math.floor(Date.now() / 1000)): GatorCaveat[] {
  const caveats: GatorCaveat[] = [
    {
      enforcer: GATOR_ENFORCERS.ValueLte,
      terms: encodeAbiParameters([{ type: 'uint256' }], [BigInt(policy.maxPerTxWei)]),
      args: '0x',
      description: `单笔不超过 ${policy.maxPerTxWei} wei`,
    },
  ]

  if (BigInt(policy.periodLimitWei) > 0n) {
    caveats.push({
      enforcer: GATOR_ENFORCERS.NativeTokenPeriodTransfer,
      terms: encodeAbiParameters(
        [{ type: 'uint256' }, { type: 'uint256' }, { type: 'uint256' }],
        [BigInt(policy.periodLimitWei), BigInt(policy.periodSeconds), BigInt(nowSec)],
      ),
      args: '0x',
      description: `每 ${policy.periodSeconds}s 跨链合计不超过 ${policy.periodLimitWei} wei`,
    })
  }

  if (policy.maxCalls > 0) {
    caveats.push({
      enforcer: GATOR_ENFORCERS.LimitedCalls,
      terms: encodeAbiParameters([{ type: 'uint256' }], [BigInt(policy.maxCalls)]),
      args: '0x',
      description: `周期内最多 ${policy.maxCalls} 次调用`,
    })
  }

  if (policy.validUntil > 0) {
    caveats.push({
      enforcer: GATOR_ENFORCERS.Timestamp,
      terms: encodeAbiParameters([{ type: 'uint128' }], [BigInt(policy.validUntil)]),
      args: '0x00', // Gator TimestampEnforcer: 0x00 = block.timestamp < threshold
      description: `有效期至 ${new Date(policy.validUntil * 1000).toISOString()}`,
    })
  }

  const targets = policy.allowedTargets[chain] ?? []
  if (targets.length > 0) {
    caveats.push({
      enforcer: GATOR_ENFORCERS.AllowedTargets,
      terms: encodeAbiParameters([{ type: 'address[]' }], [targets as Address[]]),
      args: '0x',
      description: `仅允许向 ${targets.length} 个白名单地址付款（${chain}）`,
    })
  }

  for (const cap of policy.tokenCaps) {
    if (cap.chain !== chain) continue
    caveats.push({
      enforcer: GATOR_ENFORCERS.ERC20PeriodTransfer,
      terms: encodeAbiParameters(
        [{ type: 'uint256' }, { type: 'uint256' }, { type: 'uint256' }],
        [BigInt(cap.periodAmountWei), BigInt(cap.periodSeconds), BigInt(nowSec)],
      ),
      args: '0x',
      description: `${cap.token} 每 ${cap.periodSeconds}s 不超过 ${cap.periodAmountWei}`,
    })
  }

  return caveats
}

// ── 离线校验（平台缺口：跨链聚合 + 订阅感知）────────────────────────────────

export interface SpendRequest {
  chain: string
  target: string
  amountWei: string
  /**
   * ERC-20 合约地址（082：按次固定为 USDC）。传入即按 `tokenCaps` 口径校验，
   * 金额是代币最小单位；不传为原生币（旧口径）。
   */
  token?: string
  /** 幂等键：同一笔委派重试复用（审批队列按它去重）。 */
  refId?: string
  targetAgentId?: number
  rail?: SpendRail
}

/** 周期内已发生的花费（**全部链合计**，不做按链拆分）。 */
export interface SpendUsage {
  periodTotalWei: string
  callCount: number
}

export type SpendDecisionCode =
  | 'ALLOW'
  | 'POLICY_MISSING'
  | 'POLICY_DISABLED'
  | 'POLICY_UNAVAILABLE'
  | 'POLICY_EXPIRED'
  | 'SUBSCRIPTION_COVERED'
  | 'INVALID_CHAIN'
  | 'INVALID_AMOUNT'
  | 'TARGET_NOT_ALLOWED'
  | 'PER_TX_LIMIT'
  | 'PERIOD_LIMIT'
  | 'TOKEN_NOT_ALLOWED'
  | 'TOKEN_PERIOD_LIMIT'
  | 'CALL_LIMIT'
  | 'APPROVAL_REQUIRED'
  | 'APPROVAL_PENDING'
  | 'APPROVAL_REJECTED'
  | 'APPROVED_BY_USER'

export interface SpendDecision {
  decision: 'allow' | 'deny' | 'needs_approval'
  code: SpendDecisionCode
  reason: string
  /** 本周期跨链剩余额度（wei） */
  remainingWei: string
  /** 本周期剩余调用次数（-1 = 不限） */
  remainingCalls: number
}

const allow = (code: SpendDecisionCode, reason: string, remainingWei: string, remainingCalls: number): SpendDecision => ({
  decision: 'allow', code, reason, remainingWei, remainingCalls,
})
const deny = (code: SpendDecisionCode, reason: string, remainingWei: string, remainingCalls: number): SpendDecision => ({
  decision: 'deny', code, reason, remainingWei, remainingCalls,
})
const needsApproval = (code: SpendDecisionCode, reason: string, remainingWei: string, remainingCalls: number): SpendDecision => ({
  decision: 'needs_approval', code, reason, remainingWei, remainingCalls,
})

/**
 * 纯函数校验：不含 DB / 时钟副作用，便于单测与第三方复算。
 * 判定顺序（先拒绝、后审批、最后放行）：
 *   过期 → 非法链/金额 → 目标白名单 → 单笔上限 → 周期跨链合计 → 次数上限 → 超额审批阈值。
 */
export function evaluateSpend(
  policy: SpendPolicy,
  request: SpendRequest,
  usage: SpendUsage,
  nowSec = Math.floor(Date.now() / 1000),
): SpendDecision {
  const periodLimit = BigInt(policy.periodLimitWei)
  const total = BigInt(usage.periodTotalWei)
  const remainingWei = periodLimit > total ? periodLimit - total : 0n
  const remainingCalls = policy.maxCalls > 0 ? Math.max(policy.maxCalls - usage.callCount, 0) : -1
  const remainingText = remainingWei.toString()

  if (policy.validUntil > 0 && nowSec >= policy.validUntil) {
    return deny('POLICY_EXPIRED', '花费策略已过期', remainingText, remainingCalls)
  }

  let chain: SpendChain
  try {
    chain = parseChainKey(request.chain, 'chain')
  } catch {
    return deny('INVALID_CHAIN', `不支持的链：${request.chain}`, remainingText, remainingCalls)
  }

  let amount: bigint
  try {
    amount = parseWei(request.amountWei, 'amountWei')
  } catch {
    return deny('INVALID_AMOUNT', `非法金额：${request.amountWei}`, remainingText, remainingCalls)
  }

  const targets = policy.allowedTargets[chain] ?? []
  if (targets.length > 0) {
    const target = String(request.target ?? '').toLowerCase()
    if (!targets.includes(target)) {
      return deny('TARGET_NOT_ALLOWED', `收款地址不在 ${chain} 白名单内`, remainingText, remainingCalls)
    }
  }

  // ERC-20 口径（082：按次固定 USDC）：金额是代币最小单位，与原生币额度不可比，
  // 只按 `tokenCaps` 校验；`usage` 已由调用方按 (token, 该 token 的周期) 过滤。
  const token = request.token ? String(request.token).trim().toLowerCase() : ''
  if (token) {
    const cap = policy.tokenCaps.find((c) => c.chain === chain && c.token.toLowerCase() === token)
    if (!cap) {
      return deny('TOKEN_NOT_ALLOWED', `代币 ${token} 未在 ${chain} 的花费策略中授权`, '0', remainingCalls)
    }
    const capAmount = BigInt(cap.periodAmountWei)
    const tokenUsed = BigInt(usage.periodTotalWei)
    const tokenRemaining = capAmount > tokenUsed ? capAmount - tokenUsed : 0n
    const tokenRemainingText = tokenRemaining.toString()

    if (amount > capAmount) {
      return deny('PER_TX_LIMIT', `单笔 ${amount} 超过 ${token} 周期上限 ${cap.periodAmountWei}`, tokenRemainingText, remainingCalls)
    }
    if (tokenUsed + amount > capAmount) {
      return deny('TOKEN_PERIOD_LIMIT', `代币 ${token} 周期内累计将超过 ${cap.periodAmountWei}`, tokenRemainingText, remainingCalls)
    }
    if (policy.maxCalls > 0 && usage.callCount + 1 > policy.maxCalls) {
      return deny('CALL_LIMIT', `周期内调用次数已达上限 ${policy.maxCalls}`, tokenRemainingText, remainingCalls)
    }
    return allow('ALLOW', '策略放行', (tokenRemaining - amount).toString(), remainingCalls)
  }

  if (amount > BigInt(policy.maxPerTxWei)) {
    return deny('PER_TX_LIMIT', `单笔 ${amount} 超过上限 ${policy.maxPerTxWei} wei`, remainingText, remainingCalls)
  }

  if (periodLimit > 0n && total + amount > periodLimit) {
    return deny('PERIOD_LIMIT', `周期内跨链合计将超过 ${policy.periodLimitWei} wei`, remainingText, remainingCalls)
  }

  if (policy.maxCalls > 0 && usage.callCount + 1 > policy.maxCalls) {
    return deny('CALL_LIMIT', `周期内调用次数已达上限 ${policy.maxCalls}`, remainingText, remainingCalls)
  }

  const approvalAbove = BigInt(policy.approvalAboveWei)
  if (approvalAbove > 0n && amount > approvalAbove) {
    return needsApproval(
      'APPROVAL_REQUIRED',
      `单笔 ${amount} 超过审批阈值 ${policy.approvalAboveWei} wei，需人工确认`,
      remainingText,
      remainingCalls,
    )
  }

  return allow('ALLOW', '策略放行', remainingText, remainingCalls)
}

// ── DB 层 ───────────────────────────────────────────────────────────────────

/** 全局开关：默认关（保持既有行为）；开启后才对自动代付做强制校验。 */
export function isSpendPolicyEnabled(): boolean {
  return Boolean((config as { spendPolicyEnabled?: boolean }).spendPolicyEnabled)
}

interface SpendPolicyRow {
  policy: SpendPolicy
  enabled: boolean
  validUntil: number
}

/** 读取 (subscriber, chain) 的策略；不存在返回 null。 */
export async function loadSpendPolicy(subscriber: string, chain: string): Promise<SpendPolicyRow | null> {
  const { rows } = await getPool().query(
    `SELECT policy, enabled, valid_until FROM spend_policies WHERE subscriber = $1 AND chain = $2 LIMIT 1`,
    [subscriber.toLowerCase(), chain],
  )
  if (!rows[0]) return null
  const raw = typeof rows[0].policy === 'string' ? JSON.parse(rows[0].policy) : rows[0].policy
  return {
    policy: normalizeSpendPolicy(raw),
    enabled: Boolean(rows[0].enabled),
    validUntil: Number(rows[0].valid_until ?? 0),
  }
}

/** 列出该钱包全部链的策略（前端「花费策略」页）。 */
export async function listSpendPolicies(subscriber: string): Promise<
  Array<{ chain: string; policy: SpendPolicy; enabled: boolean; validUntil: number; updated_at: string }>
> {
  const { rows } = await getPool().query(
    `SELECT chain, policy, enabled, valid_until, updated_at
       FROM spend_policies WHERE subscriber = $1 ORDER BY chain`,
    [subscriber.toLowerCase()],
  )
  return rows.map((r) => ({
    chain: String(r.chain),
    policy: normalizeSpendPolicy(typeof r.policy === 'string' ? JSON.parse(r.policy) : r.policy),
    enabled: Boolean(r.enabled),
    validUntil: Number(r.valid_until ?? 0),
    updated_at: String(r.updated_at),
  }))
}

/** 写入策略（同 (subscriber, chain) 覆盖）。 */
export async function saveSpendPolicy(
  subscriber: string,
  chain: string,
  policy: SpendPolicy,
  enabled = true,
): Promise<void> {
  await getPool().query(
    `INSERT INTO spend_policies (subscriber, chain, policy, enabled, valid_until, updated_at)
     VALUES ($1, $2, $3::jsonb, $4, $5, NOW())
     ON CONFLICT (subscriber, chain) DO UPDATE SET
       policy = EXCLUDED.policy,
       enabled = EXCLUDED.enabled,
       valid_until = EXCLUDED.valid_until,
       updated_at = NOW()`,
    [subscriber.toLowerCase(), chain, JSON.stringify(policy), enabled, policy.validUntil],
  )
}

/**
 * 周期内已花费（**全部链合计**，不做按链拆分）。
 * `opts.token` 用于 ERC-20 口径：只统计该代币，避免 6 位 / 18 位精度混加；
 * 不传则只统计原生币（`token IS NULL`）。
 */
export async function loadSpendUsage(
  subscriber: string,
  policy: SpendPolicy,
  nowSec = Math.floor(Date.now() / 1000),
  opts: { token?: string; periodSeconds?: number } = {},
): Promise<SpendUsage> {
  const since = nowSec - (opts.periodSeconds ?? policy.periodSeconds)
  const token = opts.token ? opts.token.trim().toLowerCase() : null
  const { rows } = await getPool().query(
    `SELECT COALESCE(SUM(amount_wei), 0)::text AS total, COUNT(*)::int AS calls
       FROM spend_events
      WHERE subscriber = $1
        AND decision IN ('allow', 'approved')
        AND created_at >= to_timestamp($2)
        AND (($3::text IS NULL AND token IS NULL) OR token = $3)`,
    [subscriber.toLowerCase(), since, token],
  )
  return {
    periodTotalWei: String(rows[0]?.total ?? '0'),
    callCount: Number(rows[0]?.calls ?? 0),
  }
}

/**
 * 记录一笔已放行的花费（跨链额度统计 + 审计台账）。
 * 付款本身已由 session key 上链完成（见 services/session-pay），这里只记账。
 * 幂等：同一 (subscriber, target, ref_id) 或同一 tx_hash 只记一笔（050 唯一索引），
 * 任务重试 / 凭证回填不会重复计数。
 */
export async function recordSpendEvent(p: {
  subscriber: string
  chain: string
  target: string
  amountWei: string
  /** ERC-20 合约地址（082：按次为 USDC）；不传为原生币。 */
  token?: string
  rail?: SpendRail
  refId?: string
  txHash?: string | null
  decision?: 'allow' | 'approved'
}): Promise<void> {
  await getPool().query(
    `INSERT INTO spend_events (subscriber, chain, target, amount_wei, token, rail, ref_id, tx_hash, decision)
     VALUES ($1, $2, $3, $4::numeric, $5, $6, $7, $8, $9)
     ON CONFLICT (subscriber, target, ref_id) WHERE ref_id IS NOT NULL DO NOTHING`,
    [
      p.subscriber.toLowerCase(),
      p.chain,
      p.target.toLowerCase(),
      p.amountWei,
      p.token ? p.token.toLowerCase() : null,
      p.rail ?? 'sessionKey',
      p.refId ?? null,
      p.txHash ? p.txHash.toLowerCase() : null,
      p.decision ?? 'allow',
    ],
  )
}

interface ApprovalRow {
  id: number
  status: string
  consumed_at: string | null
}

/** 最近一条与 refId 关联的审批（含已决策）。 */
async function latestApproval(subscriber: string, refId: string): Promise<ApprovalRow | null> {
  const { rows } = await getPool().query(
    `SELECT id, status, consumed_at FROM spend_approvals
      WHERE subscriber = $1 AND ref_id = $2
      ORDER BY requested_at DESC, id DESC LIMIT 1`,
    [subscriber.toLowerCase(), refId],
  )
  return rows[0] ? { id: Number(rows[0].id), status: String(rows[0].status), consumed_at: rows[0].consumed_at } : null
}

/** 创建（或复用）待审批记录；同一 refId 的 pending 行唯一。 */
async function ensureApproval(p: {
  subscriber: string
  chain: string
  target: string
  amountWei: string
  targetAgentId?: number
  refId: string
  reason: string
}): Promise<number | null> {
  await getPool().query(
    `INSERT INTO spend_approvals
       (subscriber, chain, target, amount_wei, target_agent_id, ref_id, reason)
     VALUES ($1, $2, $3, $4::numeric, $5, $6, $7)
     ON CONFLICT (subscriber, ref_id) WHERE status = 'pending' DO NOTHING`,
    [
      p.subscriber.toLowerCase(),
      p.chain,
      p.target.toLowerCase(),
      p.amountWei,
      p.targetAgentId ?? null,
      p.refId,
      p.reason.slice(0, 64),
    ],
  )
  const row = await latestApproval(p.subscriber, p.refId)
  return row?.status === 'pending' ? row.id : null
}

async function consumeApproval(id: number): Promise<void> {
  await getPool().query(
    `UPDATE spend_approvals SET consumed_at = NOW() WHERE id = $1 AND status = 'approved' AND consumed_at IS NULL`,
    [id],
  )
}

export interface SpendGate {
  allow: boolean
  code: SpendDecisionCode
  reason: string
  decision: SpendDecision['decision']
  remainingWei: string
  approvalId?: number
}

/**
 * 平台侧花费闸门（自动代付 / 订阅扣费前调用）。
 *
 * 语义：
 *   · 全局开关关闭 / 该链无策略 / 策略禁用 → 放行（不改变既有行为）；
 *   · 命中订阅（opts.subscribed 且 skipWhenSubscribed）→ 放行（订阅感知，caveat 表达不了）；
 *   · 超限 → **拒绝**；超过审批阈值 → needs_approval（写入队列，要求用户确认）；
 *   · 已审批（approved 且未消费）→ 放行并消费一次；已拒绝 → 拒绝；pending → 等待确认；
 *   · DB 不可用 → **拒绝自动代付**（fail-closed：退回人工付款，不产生未经授权的支出）。
 */
export async function authorizeSpend(
  subscriber: string,
  request: SpendRequest,
  opts: { subscribed?: boolean; nowSec?: number } = {},
): Promise<SpendGate> {
  if (!isSpendPolicyEnabled()) {
    return { allow: true, code: 'POLICY_DISABLED', reason: '花费策略未启用', decision: 'allow', remainingWei: '0' }
  }
  try {
    const row = await loadSpendPolicy(subscriber, request.chain)
    if (!row) {
      return { allow: true, code: 'POLICY_MISSING', reason: '未配置花费策略，按放行处理', decision: 'allow', remainingWei: '0' }
    }
    if (!row.enabled) {
      return { allow: true, code: 'POLICY_DISABLED', reason: '花费策略已停用', decision: 'allow', remainingWei: '0' }
    }
    if (row.policy.skipWhenSubscribed && opts.subscribed) {
      return { allow: true, code: 'SUBSCRIPTION_COVERED', reason: '已有订阅/拥有关系，跳过限额', decision: 'allow', remainingWei: '0' }
    }

    const nowSec = opts.nowSec ?? Math.floor(Date.now() / 1000)
    const token = request.token ? request.token.trim().toLowerCase() : null
    const tokenCap = token
      ? row.policy.tokenCaps.find((c) => c.chain === request.chain && c.token.toLowerCase() === token)
      : undefined
    const usage = await loadSpendUsage(subscriber, row.policy, nowSec, token ? { token, periodSeconds: tokenCap?.periodSeconds } : {})
    const result = evaluateSpend(row.policy, request, usage, nowSec)
    if (result.decision === 'deny') {
      log.warn(`[spend-policy] deny ${result.code} sub=${subscriber} chain=${request.chain} amount=${request.amountWei}: ${result.reason}`)
      return { allow: false, ...result }
    }

    const refId = request.refId?.trim()
    if (refId) {
      const prior = await latestApproval(subscriber, refId)
      if (prior?.status === 'approved' && !prior.consumed_at) {
        await consumeApproval(prior.id)
        log.info(`[spend-policy] approved once: sub=${subscriber} ref=${refId} approval=${prior.id}`)
        return { allow: true, ...allow('APPROVED_BY_USER', '已由用户人工审批放行', result.remainingWei, result.remainingCalls) }
      }
      if (prior?.status === 'rejected') {
        return { allow: false, ...deny('APPROVAL_REJECTED', '该笔支出已被用户拒绝', result.remainingWei, result.remainingCalls) }
      }
      if (result.decision === 'needs_approval') {
        const approvalId = await ensureApproval({
          subscriber,
          chain: request.chain,
          target: request.target,
          amountWei: request.amountWei,
          targetAgentId: request.targetAgentId,
          refId,
          reason: result.code,
        })
        return {
          allow: false,
          ...needsApproval(
            approvalId ? 'APPROVAL_REQUIRED' : 'APPROVAL_PENDING',
            result.reason,
            result.remainingWei,
            result.remainingCalls,
          ),
          ...(approvalId ? { approvalId } : {}),
        }
      }
      if (prior?.status === 'pending') {
        return {
          allow: false,
          ...needsApproval('APPROVAL_PENDING', '该笔支出等待人工审批', result.remainingWei, result.remainingCalls),
          approvalId: prior.id,
        }
      }
    } else if (result.decision === 'needs_approval') {
      return { allow: false, ...result }
    }

    return { allow: true, ...result }
  } catch (err: any) {
    log.warn(`[spend-policy] unavailable, deny auto-pay (fail-closed): ${err?.message ?? err}`)
    return {
      allow: false,
      code: 'POLICY_UNAVAILABLE',
      reason: `花费策略校验不可用：${err?.message ?? 'unknown error'}`,
      decision: 'deny',
      remainingWei: '0',
    }
  }
}

// ── 人工审批队列 ────────────────────────────────────────────────────────────

export interface SpendApprovalRow {
  id: number
  subscriber: string
  chain: string
  target: string
  amount_wei: string
  target_agent_id: number | null
  ref_id: string | null
  reason: string
  status: string
  requested_at: string
  decided_at: string | null
  decided_by: string | null
  consumed_at: string | null
}

export async function listSpendApprovals(
  subscriber: string,
  opts: { status?: string; limit?: number } = {},
): Promise<SpendApprovalRow[]> {
  const status = opts.status && ['pending', 'approved', 'rejected'].includes(opts.status) ? opts.status : null
  const limit = Math.min(Math.max(opts.limit ?? 50, 1), 200)
  const { rows } = await getPool().query(
    `SELECT id, subscriber, chain, target, amount_wei::text, target_agent_id, ref_id, reason,
            status, requested_at, decided_at, decided_by, consumed_at
       FROM spend_approvals
      WHERE subscriber = $1 AND ($2::text IS NULL OR status = $2)
      ORDER BY requested_at DESC, id DESC
      LIMIT $3`,
    [subscriber.toLowerCase(), status, limit],
  )
  return rows as SpendApprovalRow[]
}

/** approve / reject 一笔待审批支出（只能操作自己的记录）。 */
export async function decideSpendApproval(
  subscriber: string,
  id: number,
  decision: 'approve' | 'reject',
): Promise<SpendApprovalRow | null> {
  const status = decision === 'approve' ? 'approved' : 'rejected'
  const { rows } = await getPool().query(
    `UPDATE spend_approvals
        SET status = $3, decided_at = NOW(), decided_by = $2
      WHERE id = $1 AND subscriber = $2 AND status = 'pending'
      RETURNING id, subscriber, chain, target, amount_wei::text, target_agent_id, ref_id, reason,
                status, requested_at, decided_at, decided_by, consumed_at`,
    [id, subscriber.toLowerCase(), status],
  )
  return (rows[0] as SpendApprovalRow) ?? null
}
