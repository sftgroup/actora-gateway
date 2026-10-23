// ---------------------------------------------------------------------------
// Actora Gateway — ERC-4337 自动续订会话生命周期（用户操作）
// ---------------------------------------------------------------------------
// 用户对某个订阅开启自动续订：网关经 infraX aa-relay 创建 ERC-4337 Session
// Key（Kernel v3 智能账户 + Session Module）。用户 EOA 一次授权（ENABLE-mode
// UserOp，eth_sign 裸 ECDSA digest）后，服务端在订阅到期前用 session key 签发
// UserOp 自动续订（见 aa-renewal）。
//
// 轨道（2026-10-22 起只有一条）：chain —— 链上订阅调用
// SubscriptionManager.subscribe(planId)，订阅锚点在 chain_subscriptions，
// price 取自 subscription_plans。旧的 x402 escrow 充值轨道已下线（不预充值）。
//
// 本模块只承载"会话"生命周期：
//   enable  创建 session + 部署账户 → 返回 digest（待用户 eth_sign）
//   confirm 提交 owner 签名 → ENABLE-mode UserOp 上链授权生效
//   disable 本地停用 + 构造链上撤销 draft
//   revoke  owner 签名 disable UserOp 上链撤销（L12 残留自愈）
//   list    我的自动续订登记列表
// 续订 cron / daemon / 资金巡检在 aa-renewal；账户部署 / 残留检测在 aa-account。
//
// 方案 A（2026-10-21）：Keel 口径 **每智能账户每链仅 1 个活跃 session**，故 session
// 与计划解耦 —— 同一 (subscriber, chain) 的所有计划共用一个 session，策略按该链全部
// 启用计划聚合（详见「方案 A」段）。登记表仍是每计划一行（续订锚点按计划维度）。
// ---------------------------------------------------------------------------

import {
  encodeFunctionData,
  parseAbi,
  recoverAddress,
  type Address,
  type Hex,
} from 'viem'
import { getPool } from '../lib/db'
import { config } from '../config'
import { encryptApiKey, decryptApiKey } from '../lib/crypto'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { ZERO_ADDRESS } from '../lib/constants'
import { log } from './chain-data-reader'
import { loadSpendPolicy, normalizeSpendPolicy, saveSpendPolicy, type SpendPolicy } from './spend-policy'
import {
  AA_CHAINS,
  AA_GAS,
  AA_RELAY_PRODUCT,
  ERC20_APPROVE_SELECTOR,
  SUBSCRIBE_SELECTOR,
  aaChainSupported,
  isAaChain,
  isAutoRenewEnabled,
  relayChainFor,
  relayRequest,
  stringifyPolicy,
  submitUserOp,
  subscriptionManagerFor,
  type AaChain,
} from '../lib/aa-relay'
import {
  buildOwnerEnable,
  buildOwnerRevoke,
  ERC20_TRANSFER_SELECTOR,
  estimateKeelFees,
  keelEnableCallData,
  parseOwnerDraft,
  predictAccount,
  stringifyOwnerDraft,
  type KeelSessionPolicy,
} from '../lib/aa-keel'
import {
  ensureAccountDeployed,
  hasOnChainSession,
  isAccountDeployed,
  resolveExistingSessionId,
} from './aa-account'

/**
 * 续订轨道。2026-10-22 起只剩 'chain'；'x402' 仅保留在类型里用于识别历史登记
 * （扫描层会将其 fatal 暂停，见 aa-renewal）。
 */
export type AutoRenewRail = 'chain' | 'x402'

/** 默认续订链（既有客户端未传 chain 时的兼容值）。 */
export const DEFAULT_AA_CHAIN: AaChain = 'bsc'

/**
 * 解析并校验目标链：
 *   ① 必须是已知链（AA_CHAINS）；
 *   ② 必须已部署 AA 栈（EntryPoint/Kernel/validator 齐全）。
 * 任一不满足 → 422 明确报错，**绝不回退到其他链** —— 否则会在错误的链上
 * 发起 UserOp / 按错误的链计费（多链下 subscription_id / plan_id 只在链内唯一）。
 */
export function resolveAutoRenewChain(chain?: string): AaChain {
  const c = chain ?? DEFAULT_AA_CHAIN
  if (!isAaChain(c)) {
    const err = new Error(`chain must be one of ${AA_CHAINS.join('/')} (got '${c}')`) as Error & {
      status?: number
    }
    err.status = 400
    throw err
  }
  if (!aaChainSupported(c)) {
    const err = new Error(
      `auto-renew is not available on '${c}': AA infrastructure (EntryPoint / Kernel / validator) is not configured`,
    ) as Error & { status?: number }
    err.status = 422
    throw err
  }
  return c
}

// ============================================================================
// 轨 A：ERC-20 计价订阅（USDC/USDT）与 session 授权
// ============================================================================
// 链路事实（三条叠加，决定了下面唯一可行的形态）：
//   1. 合约是 pull：SubscriptionManager.subscribe() 对 ERC-20 计划做
//      `safeTransferFrom(msg.sender, …, plan.price)`（contracts L265），且强制
//      `msg.value == 0`（L229）⇒ 智能账户必须先给 SubscriptionManager 授信；
//   2. session key **不能调 transferFrom**（`0x23b872dd` 链上被拒，防绕过）⇒ 授信只能
//      通过 `approve` 表达，而 approve 必须由某个 UserOp 执行；
//   3. v1 的 enable callData 是 `execute(installModule(...))`（root validator 验签），
//      没有 v0 的「ENABLE-mode 良性调用」位置。
// 故采用**一次性授信**：把 `token.approve(SM, cap)` 作为**同一笔 batch 的第二段**追加在
// installModule 之后（`keelEnableCallData({ extra })`）。续订期退回**单笔 subscribe**，
// 与原生币路径同形、无额外 gas。
// ============================================================================

const ERC20_APPROVE_ABI = parseAbi([
  'function approve(address spender, uint256 amount) returns (bool)',
])

/** 该计划是否 ERC-20 计价（`pay_token` 非零）。 */
export function isTokenPlan(payToken: unknown): boolean {
  const t = String(payToken ?? '').toLowerCase()
  return t !== '' && t !== ZERO_ADDRESS
}

/**
 * ERC-20 计划的一次性授信额度 = 单价 × 会话最大续订次数（`aaAutoRenewMaxCount`）。
 *
 * 为何**刻意对齐会话自身的 `countLimit`**：该额度不超过本会话本来就被允许的最坏调用量
 * （默认 366 次），因此不引入超出会话授权的额外暴露；同时避免「额度先用完 → 后续续订必然
 * revert」的静默失败 —— 若取更小的倍数，额度耗尽后只能靠 owner 重新签名授权（重新走一遍
 * enable），而 session key 无权自行 approve。
 */
export function erc20ApproveCap(planPriceWei: bigint): bigint {
  return planPriceWei * BigInt(Math.max(config.aaAutoRenewMaxCount, 1))
}

/** `token.approve(SubscriptionManager, cap)` —— 一次性授信的唯一表达方式。 */
function approveCall(chain: string, token: string, cap: bigint): { target: Address; value: bigint; data: Hex } {
  return {
    target: token.toLowerCase() as Address,
    value: 0n,
    data: encodeFunctionData({
      abi: ERC20_APPROVE_ABI,
      functionName: 'approve',
      args: [subscriptionManagerFor(chain), cap],
    }),
  }
}

// ============================================================================
// 方案 A：单 session 覆盖多计划（session 与计划解耦）
// ============================================================================
// 旧实现按 (subscriber, agentId, planId, chain) 各建一个 session；Keel 每账户每链只允许
// 1 个活跃 session，于是同一用户开启第 2 个计划会顶掉第 1 个 → 静默不续订。现在：
//   · 登记表仍每计划一行（续订锚点 current_subscription_id 必须按计划维度）；
//   · session_id / session_signer / session_key_enc / policy_json 在
//     (subscriber, chain) 维度完全共享，策略按该链全部 enabled/pending 计划聚合：
//       - subscribe：统一白名单，valueLimit = 最高单价，dailyLimit = 单日全部合计；
//       - ERC-20 一次性授信：按 token 汇总额度（Σ price × 最大续订次数）。ENABLE-mode
//         只有一笔良性调用 ⇒ 同一 session 只能预授信一个 token，第二个 token 显式 422。
//   · 新增计划 = 策略变更 ⇒ 必须 revoke 旧 session 后重建（复用 needsSessionRevoke 流程）。
// ============================================================================

/** 聚合策略的计划维度条目（rail 恒为 'chain'；字段保留以兼容既有调用方）。 */
export interface RenewPlanEntry {
  planId: number
  priceWei: bigint
  payToken: string | null
  rail: AutoRenewRail
}

/**
 * 该 session 需要覆盖的计划集合 = 同 (subscriber, chain) 的 enabled/pending 登记行
 * + 本次计划（可能尚未登记 / 刚被重新启用）。按 plan_id 排序，保证策略稳定。
 */
export async function loadRenewPlanSet(
  subscriber: string,
  chain: AaChain,
  current: RenewPlanEntry,
): Promise<RenewPlanEntry[]> {
  const { rows } = await getPool().query(
    `SELECT ar.plan_id, sp.price, sp.pay_token
     FROM aa_auto_renew ar
     JOIN subscription_plans sp ON sp.plan_id = ar.plan_id AND sp.chain = ar.chain
     WHERE ar.subscriber = $1 AND ar.chain = $2 AND ar.renew_status IN ('enabled', 'pending')
       -- x402 轨道已下线：历史登记不参与策略聚合（扫描层会将其 fatal 暂停）
       AND COALESCE(ar.rail, 'chain') <> 'x402'
     ORDER BY ar.plan_id`,
    [subscriber.toLowerCase(), chain],
  )
  const byPlan = new Map<number, RenewPlanEntry>()
  for (const r of rows) {
    byPlan.set(Number(r.plan_id), {
      planId: Number(r.plan_id),
      priceWei: BigInt(String(r.price)),
      payToken: r.pay_token ?? null,
      rail: 'chain',
    })
  }
  byPlan.set(current.planId, current)
  return [...byPlan.values()].sort((a, b) => a.planId - b.planId)
}

/** token → 一次性授信总额度（Σ price × 最大续订次数）。 */
function tokenApproveCaps(plans: RenewPlanEntry[]): Map<string, bigint> {
  const caps = new Map<string, bigint>()
  for (const p of plans) {
    if (p.rail !== 'chain' || !isTokenPlan(p.payToken)) continue
    const token = String(p.payToken).toLowerCase()
    caps.set(token, (caps.get(token) ?? 0n) + erc20ApproveCap(p.priceWei))
  }
  return caps
}

/**
 * enable 那笔 batch 里、installModule 之后的追加调用（v1 没有 ENABLE-mode 良性调用位置）：
 *   · 计划集合含 ERC-20 计划 → `token.approve(SM, 聚合额度)`（一次性授信）；
 *   · 全是原生币计划 → 无追加调用。
 */
export function enableExtras(
  chain: string,
  plans: RenewPlanEntry[],
): Array<{ target: Address; value: bigint; data: Hex }> {
  const caps = tokenApproveCaps(plans)
  if (caps.size === 0) return []
  const [token, cap] = [...caps.entries()][0]!
  return [approveCall(chain, token, cap)]
}

/** 按聚合后的计划集合生成 session 策略（targets / selectors / 限额）。 */
export function buildSessionPermissions(chain: AaChain, plans: RenewPlanEntry[]): any[] {
  const caps = tokenApproveCaps(plans)
  if (caps.size > 1) {
    const err = new Error(
      `a single auto-renew session can pre-approve only one ERC-20 token (got ${[...caps.keys()].join(', ')}); ` +
        'keep token-priced plans on one stablecoin, or use native-priced plans',
    ) as Error & { status?: number }
    err.status = 422
    throw err
  }
  const chainPlans = plans.filter((p) => p.rail === 'chain')
  const nativePlans = chainPlans.filter((p) => !isTokenPlan(p.payToken))
  const permissions: any[] = []

  // ① 一次性授信（每个 token 一条；最多一个 token —— 见上）
  for (const [token, cap] of caps) {
    permissions.push({
      targets: [token as Address],
      selectors: [ERC20_APPROVE_SELECTOR],
      valueLimit: 1n, // SDK 约定 0n = 不限，故用 1 wei 表达「必须为 0」
      countLimit: 1,
      dailyLimit: 0n,
      tokenLimits: [{ token: token as Address, maxPerTx: cap, maxDaily: cap }],
    })
  }
  // ② 链上续订：subscribe(planId) 统一白名单（多计划共用同一 SubscriptionManager）
  if (chainPlans.length > 0) {
    const maxNative = nativePlans.reduce((m, p) => (p.priceWei > m ? p.priceWei : m), 0n)
    permissions.push({
      targets: [subscriptionManagerFor(chain)],
      selectors: [SUBSCRIBE_SELECTOR],
      // ERC-20 计划合约强制 msg.value == 0，故下限 1 wei；原生币计划取最高单价
      valueLimit: maxNative > 1n ? maxNative : 1n,
      countLimit: config.aaAutoRenewMaxCount * chainPlans.length,
      dailyLimit: nativePlans.reduce((s, p) => s + p.priceWei, 0n),
    })
  }
  return permissions
}

// ============================================================================
// L12：链上 session 残留检测 + 撤销 UserOp（KeelSessionValidator 单副本自愈）
// 根因：账户链上已安装 slot 0 的 KeelSessionValidator 时，再 installModule 同一副本
// 会被拒。自愈 = enable 前探测残留 → 构造 owner 撤销 UserOp（两段 batch，一笔上链）
// → 再 enable。撤销走 **root nonce 通道**，会推进账户 nonce —— 因此必须在
// enable digest 生成之前完成撤销。
//
// ⚠️ 撤销必须两段（Keel 2026-10-23 明确）：
//   ① uninstallModule(VALIDATOR, validatorCopy, '0x')
//   ② uninstallModule(HOOK, hookCopy, abi.encode(sessionId))
// 只发 ① 会在 hook 里残留 session —— preCheck 是 union 语义（任一已装 session 准入
// 即通过），旧策略仍参与准入（限额绕过）。②的 deInitData 触发 hook.onUninstall 删除
// 该 session，Kernel 同时复位 root config 的 hook；**不需要** invalidateNonce。
// ============================================================================

/** 裸 secp256k1 恢复签名人（失败返回 null）。用于判定能否走 relay 的 /revoke 预校验。 */
async function rawSecp256k1Signer(hash: string, signature: string): Promise<string | null> {
  try {
    return await recoverAddress({ hash: hash as Hex, signature: signature as Hex })
  } catch {
    return null
  }
}

/** 构造撤销旧 session 的 UserOp draft（未签名；两段批量，root nonce 通道）。 */
async function buildDisableUserOpDraft(
  accountAddress: string,
  sessionId: string,
  chain: AaChain = DEFAULT_AA_CHAIN,
): Promise<{ account: Address; op: any; userOpHash: Hex }> {
  const fees = await estimateKeelFees(chain)
  const draft = await buildOwnerRevoke({
    chain,
    account: accountAddress as Address,
    slot: 0,
    sessionId,
    gas: { ...AA_GAS, ...fees },
  })
  return { account: accountAddress as Address, op: draft.op, userOpHash: draft.userOpHash as Hex }
}

/** 撤销链上 session（owner 对 disableUserOpHash 的 eth_sign 裸 ECDSA 签名）。
 *  上链前重建 draft 并校验 userOpHash 与前端签名一致（防 nonce 变化导致签名失配）。 */
export async function revokeAutoRenew(p: {
  subscriber: string
  agentId: number
  planId: number
  disableUserOpHash: string
  ownerSignature: string
  /** 目标链（缺省 BSC） */
  chain?: string
  /** L12 残留兜底：登记表行被清空时由调用方回传 enable 响应里的 accountAddress/disableSessionId */
  accountAddress?: string
  sessionId?: string
}): Promise<{ revoked: boolean; userOpHash: string; txHash: string | null }> {
  if (!isAutoRenewEnabled()) throw new Error('Auto-renew (ERC-4337) not enabled on this gateway')
  const chain = resolveAutoRenewChain(p.chain)
  const { rows } = await getPool().query(
    `SELECT account_address, session_id, revoke_draft_json FROM aa_auto_renew
     WHERE subscriber = $1 AND agent_id = $2 AND plan_id = $3 AND chain = $4`,
    [p.subscriber.toLowerCase(), p.agentId, p.planId, chain],
  )
  const row = rows[0]
  // DB 优先；登记表行缺失（历史残留场景）时回退到 enable 响应的兜底参数。
  // 完整性仍由 userOpHash 比对保证：签名绑定 op，op 变了则哈希失配 → 409。
  const accountAddress = row?.account_address ?? p.accountAddress
  const sessionId = row?.session_id ?? p.sessionId
  if (!accountAddress || !sessionId) {
    const err = new Error('no session to revoke (call enable or disable first)') as Error & { status?: number }
    err.status = 404
    throw err
  }
  // 优先用 disable 时冻结的草稿（relay /disable 的 draft 或本地构造）：
  // 撤销 hash 绑定 nonce/gas，重建会得到不同摘要（用户签名失配）。
  const stored = row?.revoke_draft_json ? parseOwnerDraft(row.revoke_draft_json) : null
  let op: any
  let userOpHash: string
  if (stored && stored.userOpHash.toLowerCase() === p.disableUserOpHash.toLowerCase()) {
    op = stored.op
    userOpHash = stored.userOpHash
  } else {
    // 兜底（如 L12 残留流程未落草稿）：重建并比对，失配说明状态已变
    const rebuilt = await buildDisableUserOpDraft(String(accountAddress), String(sessionId), chain)
    if (rebuilt.userOpHash.toLowerCase() !== p.disableUserOpHash.toLowerCase()) {
      const err = new Error(
        'session state changed since the revoke request was prepared — retry enable',
      ) as Error & { status?: number }
      err.status = 409
      throw err
    }
    op = rebuilt.op
    userOpHash = rebuilt.userOpHash
  }
  // 对齐 Keel 2026-10-23 会话接口：撤销上链走 POST /v1/wallet/session/revoke
  // （relay 只做三件事：校验 owner 派生账户 + 校验签名 + 校验 op 的 hash 与 userOpHash
  //  一致，然后计费广播）。op 无需预置 signature，relay 侧注入 owner 签名。
  //
  // ⚠️ relay 的签名预校验是 recoverAddress({ hash: userOpHash, signature })，**只认裸
  // secp256k1**。若用户钱包只能出 EIP-191（personal_sign），recover 不到 owner →
  // 改走 bundler（两条路径链上都接受）。
  const rawSignature = await rawSecp256k1Signer(userOpHash, p.ownerSignature)
  // null = 用户钱包出的是 EIP-191（personal_sign），relay 的 recover 预校验必然失败
  if (!rawSignature || rawSignature.toLowerCase() !== p.subscriber.toLowerCase()) {
    log.warn(
      `[aa-session] revoke: signature is not raw secp256k1 over userOpHash (recovered=${rawSignature ?? 'n/a'}) — submit via bundler`,
    )
    const submitted = await submitUserOp({ ...op, signature: p.ownerSignature }, { pollMs: 150_000, chain })
    const ok = submitted.status === 'confirmed' && Boolean(submitted.receipt?.success)
    return { revoked: ok, userOpHash: submitted.userOpHash, txHash: submitted.receipt?.txHash ?? null }
  }
  const result = await relayRequest(
    '/v1/wallet/session/revoke',
    {
      chain: relayChainFor(chain),
      account: accountAddress,
      owner: p.subscriber,
      sessionId,
      userOpHash,
      signature: p.ownerSignature,
      op,
      wait: true,
    },
    150_000,
  )
  const revoked = Boolean(result?.receipt?.success)
  if (revoked) {
    log.info(
      `[aa-session] session revoked on-chain: chain=${chain} sub=${p.subscriber} plan=${p.planId} account=${accountAddress} session=${String(sessionId).slice(0, 10)}… op=${result?.userOpHash}`,
    )
  } else {
    log.warn(`[aa-session] revoke op failed on-chain: chain=${chain} sub=${p.subscriber} plan=${p.planId} account=${accountAddress} op=${result?.userOpHash}`)
  }
  return {
    revoked,
    userOpHash: result?.userOpHash as string,
    txHash: result?.receipt?.txHash ?? null,
  }
}

export interface CreateAutoRenewParams {
  /** 用户 EOA（session owner） */
  subscriber: string
  agentId: number
  planId: number
  /** 当前生效订阅：chain_subscriptions.subscription_id（按链唯一）。 */
  subscriptionId: number
  /** 一期价格（wei），必须与链上订阅金额一致 */
  planPriceWei?: string
  /**
   * 订阅所在的链（缺省 'bsc'）。**必须与订阅实际所在链一致**：
   * subscription_id / plan_id 只在链内唯一，传错链会按别的链的价格计费。
   */
  chain?: string
}

/**
 * enable：创建 session + 部署账户 + 计算授权 digest（用户 eth_sign 后走 confirm）。
 * 返回 digest 前不产生任何用户侧链上操作。
 */
export async function createAutoRenew(p: CreateAutoRenewParams): Promise<{
  accountAddress: string
  accountDeployed: boolean
  sessionId: string
  sessionSigner: string
  digest: string
  validUntil: string
  /** L12：账户链上残留旧 session，需先撤销（前端签名 disableUserOpHash 后调 revoke）再重试 enable */
  needsSessionRevoke?: boolean
  disableUserOpHash?: string
  disableSessionId?: string
}> {
  if (!isAutoRenewEnabled()) throw new Error('Auto-renew (ERC-4337) not enabled on this gateway')
  const pool = getPool()
  // 目标链：必须已部署 AA 栈（否则 422），且后面的所有查询都按它限定
  const chain = resolveAutoRenewChain(p.chain)

  // ① 校验订阅归属 + 计划一致性（锚点 = chain_subscriptions，**按链**限定 ——
  //    多链下 subscription_id / plan_id 只在链内唯一）
  const subRes = await pool.query(
    `SELECT subscription_id, agent_id, subscriber, status, amount_wei
     FROM chain_subscriptions WHERE subscription_id = $1 AND chain = $2`,
    [p.subscriptionId, chain],
  )
  const sub = subRes.rows[0]
  if (!sub) throw new Error(`subscription #${p.subscriptionId} not found on ${chain}`)
  if (String(sub.subscriber).toLowerCase() !== p.subscriber.toLowerCase()) {
    throw new Error('subscription does not belong to this wallet')
  }
  if (Number(sub.status) !== 1) throw new Error('subscription is not active')
  if (p.planPriceWei && sub.amount_wei !== p.planPriceWei) throw new Error('plan price mismatch (subscription vs provided)')
  const planRes = await pool.query(
    `SELECT plan_id, agent_id, price, active, pay_token FROM subscription_plans
     WHERE plan_id = $1 AND chain = $2`,
    [p.planId, chain],
  )
  const plan = planRes.rows[0]
  if (!plan || Number(plan.agent_id) !== p.agentId) throw new Error(`plan not found for agent on ${chain}`)
  if (!plan.active) throw new Error('plan is inactive')
  if (p.planPriceWei && String(plan.price) !== String(p.planPriceWei)) {
    throw new Error('plan price mismatch (plan vs provided)')
  }
  const planPriceWei = String(plan.price)

  // ② 预测智能账户地址（factory.getAddress 纯 CREATE2 view，salt=0；与 relay / App
  //    端派生规则一致。**不用** EntryPoint.getSenderAddress）
  const predictedAccount = await predictAccount(chain, p.subscriber as Address, 0n)

  // ③ L12 自愈：账户链上已安装 slot 0 的 KeelSessionValidator 时，再 installModule
  //    同一副本会被拒。先返回撤销 draft 由前端签名上链，再重试 enable。
  //    撤销走 root 非 ENABLE 通道（推进账户 nonce），故必须在本次 digest 生成前完成。
  if (await hasOnChainSession(predictedAccount, chain)) {
    const oldSessionId = await resolveExistingSessionId(p.subscriber, p.agentId, p.planId, predictedAccount, chain)
    if (!oldSessionId) {
      const err = new Error(
        'smart account has an existing on-chain session that cannot be auto-revoked — please contact support',
      ) as Error & { status?: number }
      err.status = 409
      throw err
    }
    const { userOpHash } = await buildDisableUserOpDraft(predictedAccount, oldSessionId, chain)
    log.info(
      `[aa-session] on-chain session residue detected — revoke first: chain=${chain} sub=${p.subscriber} account=${predictedAccount} session=${oldSessionId.slice(0, 10)}…`,
    )
    return {
      needsSessionRevoke: true,
      accountAddress: predictedAccount,
      accountDeployed: true,
      disableSessionId: oldSessionId,
      disableUserOpHash: userOpHash,
      // enable 专属字段置空（前端在 needsSessionRevoke 分支不消费）
      sessionId: '',
      sessionSigner: '',
      digest: '',
      validUntil: '',
    }
  }

  const now = Math.floor(Date.now() / 1000)
  const validUntil = now + config.aaAutoRenewSessionDays * 86400
  const priceWei = BigInt(planPriceWei)
  // 方案 A：策略按该 (subscriber, chain) 上全部启用计划聚合（不只是本次计划）
  const planSet = await loadRenewPlanSet(p.subscriber, chain, {
    planId: p.planId,
    priceWei,
    payToken: plan.pay_token ?? null,
    rail: 'chain',
  })
  const permissions = buildSessionPermissions(chain, planSet)
  const extras = enableExtras(chain, planSet)
  // ④ session key 自持：网关本地生成 keypair，只把 signer **地址**交给 Keel
  //    （relay 不生成、不落库私钥，keyCustody=client）。私钥仅加密存于
  //    aa_auto_renew.session_key_enc，供后台离线签发续订 UserOp。
  const sessionKey = generatePrivateKey()
  const sessionSignerAddress = privateKeyToAccount(sessionKey).address
  const relay = await relayRequest('/v1/wallet/session', {
    chain: relayChainFor(chain),
    product: AA_RELAY_PRODUCT,
    owner: p.subscriber,
    permissions,
    validUntil,
    signer: sessionSignerAddress,
  })
  const accountAddress = relay.accountAddress as string
  const sessionId = relay.sessionId as string
  // 旧服务会忽略 signer 并返回自己生成的 key：地址不一致时启用必报 AA24，
  // 这里直接失败，避免把用户引到「签名无效」的错误排查方向。
  if (String(relay.signer).toLowerCase() !== sessionSignerAddress.toLowerCase()) {
    throw new Error(
      `session relay ignored client signer (expected ${sessionSignerAddress}, got ${relay.signer})`,
    )
  }
  const sessionSigner = sessionSignerAddress

  // ⑤ 部署智能账户：
  //    a) 平台代付（配了 AA_DEPLOYER_PRIVATE_KEY）→ 先单独部署，enable op 不带 factory；
  //    b) 未配 → enable op 自带 factory+factoryData（Keel 2.3.2 口径，首笔 gas 由
  //       owner / token paymaster 承担），relay 不代部署。
  const accountDeployed =
    (await isAccountDeployed(chain, accountAddress as Address)) ||
    (config.aaDeployerPrivateKey
      ? await ensureAccountDeployed(accountAddress as Address, p.subscriber as Address, chain)
      : false)

  // ⑥ 本地编码 enable callData + 构造 owner 待签名 op
  //    nonce 走 **root 通道**（getNonce(account, 0)）——relay 返回的 enableCallData 是
  //    execute(installModule(...))，验证阶段 session validator 还没装上，必须由 root
  //    验签；按 ENABLE 模式提交会 revert（Keel 2026-10-23 口径）。
  const policy: KeelSessionPolicy = {
    network: 'evm',
    sessionId,
    signer: sessionSigner as Address,
    validAfter: 0n,
    validUntil: BigInt(validUntil),
    permissions,
  }
  const draft = await buildOwnerEnable({
    chain,
    owner: p.subscriber as Address,
    account: accountAddress as Address,
    // 本地编码而非直接用 relay.enableCallData：ERC-20 计划需要同笔追加 approve
    // （relay 的 callData 只有 installModule 一段）；两者无 extra 时逐字节一致。
    enableCallData: keelEnableCallData({
      chain,
      account: accountAddress as Address,
      policy,
      slot: 0,
      ...(extras.length ? { extra: extras } : {}),
    }),
    slot: 0,
    ...(accountDeployed ? {} : { deploy: true }),
    gas: { ...AA_GAS, ...(await estimateKeelFees(chain)) },
  })

  // ⑦ 登记 aa_auto_renew（pending，待用户签名确认；同一 (链, 套餐) 重复开启时覆盖为最新 session）
  //    rail 恒为 'chain'，current_fiat_subscription_id 恒为 NULL（x402 轨道已下线）。
  //    enable_draft_json 冻结整份待签名 op：userOpHash 绑定 nonce/gas，confirm 必须原样提交。
  const encKey = encryptApiKey(sessionKey, config.masterEncryptionKey)
  await pool.query(
    `INSERT INTO aa_auto_renew
       (subscriber, agent_id, plan_id, chain, account_address, current_subscription_id, rail,
        current_fiat_subscription_id, session_id, session_signer, session_key_enc,
        policy_json, module_version, slot, enable_draft_json, renew_status, updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,'v1',0,$13::jsonb,'pending',NOW())
     ON CONFLICT (subscriber, agent_id, plan_id, chain) DO UPDATE SET
       account_address = EXCLUDED.account_address,
       current_subscription_id = EXCLUDED.current_subscription_id,
       rail = EXCLUDED.rail,
       current_fiat_subscription_id = EXCLUDED.current_fiat_subscription_id,
       session_id = EXCLUDED.session_id,
       session_signer = EXCLUDED.session_signer,
       session_key_enc = EXCLUDED.session_key_enc,
       policy_json = EXCLUDED.policy_json,
       module_version = EXCLUDED.module_version,
       slot = EXCLUDED.slot,
       enable_draft_json = EXCLUDED.enable_draft_json,
       revoke_draft_json = NULL,
       renew_status = 'pending',
       last_renew_err = NULL,
       disabled_at = NULL,
       updated_at = NOW()`,
    [
      p.subscriber.toLowerCase(),
      p.agentId,
      p.planId,
      chain,
      accountAddress.toLowerCase(),
      p.subscriptionId,
      'chain',
      null,
      sessionId,
      sessionSigner.toLowerCase(),
      encKey,
      stringifyPolicy(policy),
      stringifyOwnerDraft(draft),
    ],
  )
  // 方案 A：session 在 (subscriber, chain) 维度共享 —— 把新 session 写回该链所有
  // enabled/pending 登记行，并统一置 pending（链上 enable 确认后由 confirm 一起置 enabled）。
  // 只动 session 相关列 + 状态，不动各计划的续订锚点（current_subscription_id 等）。
  await pool.query(
    `UPDATE aa_auto_renew
        SET account_address = $3, session_id = $4, session_signer = $5, session_key_enc = $6,
            policy_json = $7::jsonb, module_version = 'v1', slot = 0,
            enable_draft_json = $8::jsonb, revoke_draft_json = NULL,
            renew_status = 'pending', last_renew_err = NULL,
            disabled_at = NULL, updated_at = NOW()
      WHERE subscriber = $1 AND chain = $2 AND renew_status IN ('enabled', 'pending')`,
    [
      p.subscriber.toLowerCase(),
      chain,
      accountAddress.toLowerCase(),
      sessionId,
      sessionSigner.toLowerCase(),
      encKey,
      stringifyPolicy(policy),
      stringifyOwnerDraft(draft),
    ],
  )
  log.info(
    `[aa-session] session created: chain=${chain} sub=${p.subscriber} plan=${p.planId} plans=${planSet.length} account=${accountAddress} session=${sessionId.slice(0, 10)}…`,
  )

  return {
    accountAddress,
    accountDeployed,
    sessionId,
    sessionSigner,
    digest: draft.userOpHash,
    validUntil: String(validUntil),
  }
}

export interface ConfirmAutoRenewParams {
  subscriber: string
  agentId: number
  planId: number
  /** 前端对 digest 的裸 ECDSA 签名（eth_sign 语义，65 字节） */
  ownerSignature: string
  /**
   * 订阅所在的链（缺省 'bsc'）。**必须与 enable 时传的 chain 一致**：
   * 重建 draft 时若链不同，合约地址/链 id 变化 → draft 与用户签名的 digest 失配（409）。
   */
  chain?: string
}

/**
 * confirm：把 owner 签名填进 enable 时冻结的 op → 提交上链。
 *
 * v1 的 owner enable 是**单签名**：root validator 对 `userOpHash` 裸验签，不再需要
 * v0 的 `signEnableUserOp`（config ‖ validatorData ‖ hookData ‖ …）拼装，也不需要
 * session key 参与签名。op 必须原样复用 enable 时的草稿 —— userOpHash 绑定 nonce/gas。
 */
export async function confirmAutoRenew(p: ConfirmAutoRenewParams): Promise<{
  userOpHash: string
  txHash: string | null
  receiptSuccess: boolean
}> {
  if (!isAutoRenewEnabled()) throw new Error('Auto-renew (ERC-4337) not enabled on this gateway')
  const chain = resolveAutoRenewChain(p.chain)
  const pool = getPool()
  const { rows } = await pool.query(
    `SELECT session_id, enable_draft_json
     FROM aa_auto_renew
     WHERE subscriber = $1 AND agent_id = $2 AND plan_id = $3 AND chain = $4 AND renew_status = 'pending'
     ORDER BY updated_at DESC LIMIT 1`,
    [p.subscriber.toLowerCase(), p.agentId, p.planId, chain],
  )
  if (!rows[0]) throw new Error('no pending auto-renew session (call enable first)')
  const row = rows[0]
  if (!row.enable_draft_json) {
    // v0 历史登记（无 slot / 无草稿）：v1 下无法复用，必须重新 enable 一次。
    const err = new Error(
      'pending session was created by the legacy (v0) session module — call enable again to re-authorize',
    ) as Error & { status?: number }
    err.status = 409
    throw err
  }
  const draft = parseOwnerDraft(row.enable_draft_json)
  const op = { ...draft.op, signature: p.ownerSignature }
  const result = await submitUserOp(op, { pollMs: 150_000, chain })

  const receiptSuccess = result.status === 'confirmed' && Boolean(result.receipt?.success)
  if (receiptSuccess) {
    // 方案 A：session 覆盖多计划 → 按 session 置 enabled（而非单个 plan 行）
    await pool.query(
      `UPDATE aa_auto_renew SET renew_status = 'enabled', last_renew_err = NULL,
         renew_fail_count = 0, paused_reason = NULL, paused_at = NULL, updated_at = NOW()
       WHERE subscriber = $1 AND chain = $2 AND session_id = $3`,
      [p.subscriber.toLowerCase(), chain, row.session_id],
    )
    log.info(`[aa-session] enabled: chain=${chain} sub=${p.subscriber} plan=${p.planId} op=${result?.userOpHash}`)
  } else {
    // 链上授权失败：保持 pending 允许用户重签；记录原因便于前端展示
    const reason = `enable UserOp failed on-chain (op=${result?.userOpHash ?? 'n/a'})`
    await pool.query(
      `UPDATE aa_auto_renew SET last_renew_err = $1, updated_at = NOW()
       WHERE subscriber = $2 AND chain = $3 AND session_id = $4`,
      [reason, p.subscriber.toLowerCase(), chain, row.session_id],
    )
    log.warn(`[aa-session] enable failed: chain=${chain} sub=${p.subscriber} plan=${p.planId} → ${reason}`)
  }
  return {
    userOpHash: result?.userOpHash as string,
    txHash: result?.receipt?.txHash ?? null,
    receiptSuccess,
  }
}

export interface DisableAutoRenewParams {
  subscriber: string
  agentId: number
  planId: number
  /** 订阅所在的链（缺省 'bsc'）；必须与 enable 时一致，否则查不到登记行（404） */
  chain?: string
}

/** disable：本地停用（后续不再续订）。同时构造链上撤销 draft（disableUserOpHash），
 *  前端 eth_sign 后调 revokeAutoRenew 才能真正撤销链上 session（L12 防残留）。 */
export async function disableAutoRenew(p: DisableAutoRenewParams): Promise<{
  disableCallData?: string
  disableUserOpHash?: string
  accountAddress?: string
  sessionId?: string
}> {
  const chain = resolveAutoRenewChain(p.chain)
  const pool = getPool()
  const { rows } = await pool.query(
    `SELECT account_address, session_id FROM aa_auto_renew
     WHERE subscriber = $1 AND agent_id = $2 AND plan_id = $3 AND chain = $4`,
    [p.subscriber.toLowerCase(), p.agentId, p.planId, chain],
  )
  if (!rows[0]) {
    const err = new Error('auto-renew not registered for this plan') as Error & { status?: number }
    err.status = 404
    throw err
  }
  await pool.query(
    `UPDATE aa_auto_renew SET renew_status = 'disabled', disabled_at = NOW(), updated_at = NOW(),
       renew_fail_count = 0, paused_reason = NULL, paused_at = NULL
     WHERE subscriber = $1 AND agent_id = $2 AND plan_id = $3 AND chain = $4`,
    [p.subscriber.toLowerCase(), p.agentId, p.planId, chain],
  )
  let disableCallData: string | undefined
  let disableUserOpHash: string | undefined
  const accountAddress = rows[0].account_address ? String(rows[0].account_address) : undefined
  const sessionId = rows[0].session_id ? String(rows[0].session_id) : undefined
  // 方案 A：session 在 (subscriber, chain) 维度共享 —— 还有其他计划在用时**只做本地停用**，
  // 绝不能撤销链上 session（否则会把其他计划的自动续订一起废掉）。
  if (sessionId) {
    const { rows: shared } = await pool.query(
      `SELECT 1 FROM aa_auto_renew
       WHERE subscriber = $1 AND chain = $2 AND session_id = $3
         AND renew_status IN ('enabled', 'pending') LIMIT 1`,
      [p.subscriber.toLowerCase(), chain, sessionId],
    )
    if (shared.length > 0) {
      log.info(
        `[aa-session] disabled (session kept for other plans): chain=${chain} sub=${p.subscriber} plan=${p.planId} session=${sessionId.slice(0, 10)}…`,
      )
      return { accountAddress, sessionId }
    }
  }
  try {
    const relay = await relayRequest('/v1/wallet/session/disable', {
      chain: relayChainFor(chain),
      product: AA_RELAY_PRODUCT,
      account: rows[0].account_address,
      sessionId: rows[0].session_id,
    })
    disableCallData = relay?.disableCallData
    // v1 的 /disable 直接返回撤销草稿 { op, userOpHash }（服务端已估 gas 并重算 hash）；
    // draft = null 表示不可撤销（典型：v0 历史行，无链上撤销路径）。
    // 冻结到 revoke_draft_json：撤销 hash 绑定 nonce/gas，revoke 必须原样回传。
    if (relay?.draft?.userOpHash) {
      disableUserOpHash = String(relay.draft.userOpHash)
      await pool.query(
        `UPDATE aa_auto_renew SET revoke_draft_json = $5::jsonb, updated_at = NOW()
          WHERE subscriber = $1 AND agent_id = $2 AND plan_id = $3 AND chain = $4`,
        [
          p.subscriber.toLowerCase(),
          p.agentId,
          p.planId,
          chain,
          stringifyOwnerDraft({
            account: String(rows[0].account_address) as Address,
            op: relay.draft.op,
            userOpHash: relay.draft.userOpHash,
          }),
        ],
      )
    } else if (accountAddress && sessionId) {
      // 兼容 relay 未回 draft 的情况：本地按两段 batch 构造（root nonce 通道）
      const draft = await buildDisableUserOpDraft(accountAddress, sessionId, chain)
      disableUserOpHash = draft.userOpHash
      await pool.query(
        `UPDATE aa_auto_renew SET revoke_draft_json = $5::jsonb, updated_at = NOW()
          WHERE subscriber = $1 AND agent_id = $2 AND plan_id = $3 AND chain = $4`,
        [p.subscriber.toLowerCase(), p.agentId, p.planId, chain, stringifyOwnerDraft(draft)],
      )
    }
  } catch {
    // 本地停用已生效；链上撤销需要 owner 签名上链，可后续处理
  }
  log.info(`[aa-session] disabled: chain=${chain} sub=${p.subscriber} plan=${p.planId}`)
  return { disableCallData, disableUserOpHash, accountAddress, sessionId }
}

// ============================================================================
// 按次调用 session 授权（2026-10-22）
// ============================================================================
// 与自动续订共用智能账户与 session 机制，但**不预充值**：
//   · 权限来自 spend_policies（单笔 / 周期 / 次数 / 收款白名单）；
//   · 放行时由 session key 现签一笔转账（x402 凭证）并 verify 上链（services/session-pay）；
//   · 一个 (subscriber, chain) 一条授权，重新创建即覆盖（pending → confirm 后 enabled）。

/**
 * 按次调用的 permission（v1：**每条规则必须有显式 target**，v1 已删除
 * `allowAnyTransfer` 哨兵）：
 *   · 配了 tokenCaps（ERC-20）→ token 合约 + `transfer(address,uint256)` selector，
 *     收款人写在 calldata 里 ⇒ 任意收款人；单笔/日额度由 tokenLimits 链上硬约束；
 *   · 否则配了 allowedTargets → 原生币转账白名单；
 *   · 两者都没有 → 422（不能静默放行；原生币做不到任意收款人，请改用 USDC/USDT）。
 */
function spendSessionPermissions(policy: SpendPolicy, chain: AaChain): any[] {
  const maxPerTx = BigInt(policy.maxPerTxWei)
  const maxDaily = BigInt(policy.periodLimitWei)

  const caps = policy.tokenCaps.filter((c) => c.chain === chain)
  if (caps.length > 0) {
    return caps.map((c) => {
      const period = BigInt(c.periodAmountWei)
      return {
        targets: [c.token.toLowerCase()],
        selectors: [ERC20_TRANSFER_SELECTOR],
        countLimit: policy.maxCalls,
        // ERC-20 最小单位口径：tokenLimits 是链上硬上限（与原生币 maxPerTxWei 不同币种，不混用）
        tokenLimits: [
          {
            token: c.token.toLowerCase(),
            maxPerTx: period,
            maxDaily: period,
          },
        ],
      }
    })
  }

  const targets = policy.allowedTargets[chain] ?? []
  if (targets.length > 0) {
    return [
      {
        targets,
        valueLimit: maxPerTx,
        countLimit: policy.maxCalls,
        dailyLimit: maxDaily,
      },
    ]
  }

  const err = new Error(
    `spend policy for '${chain}' has no target: add tokenCaps (ERC-20, recommended — any payee) ` +
      `or allowedTargets (native, fixed payees). The v1 session validator rejects empty target lists.`,
  ) as Error & { status?: number }
  err.status = 422
  throw err
}

export interface CreateSpendSessionParams {
  subscriber: string
  chain?: string
  /** 业务策略；省略则读取已保存的 spend_policies（都不存在 → 400）。 */
  policy?: unknown
}

/**
 * enable：创建按次 session + 部署账户 + 计算授权 digest（用户 eth_sign 后走 confirm）。
 * 返回 digest 前不产生任何用户侧链上操作。
 */
export async function createSpendSession(p: CreateSpendSessionParams): Promise<{
  accountAddress: string
  accountDeployed: boolean
  sessionId: string
  sessionSigner: string
  digest: string
  validUntil: string
  needsSessionRevoke?: boolean
  disableUserOpHash?: string
  disableSessionId?: string
}> {
  if (!isAutoRenewEnabled()) throw new Error('Session authorization (ERC-4337) not enabled on this gateway')
  const chain = resolveAutoRenewChain(p.chain)
  const pool = getPool()
  const sub = p.subscriber.toLowerCase()

  // ① 策略：请求体优先并落库；否则用已保存的（绝不用默认值静默放行）。
  let policy: SpendPolicy
  if (p.policy !== undefined) {
    policy = normalizeSpendPolicy(p.policy)
    await saveSpendPolicy(sub, chain, policy, true)
  } else {
    const saved = await loadSpendPolicy(sub, chain)
    if (!saved) {
      const err = new Error('spend policy required: pass `policy` or save one via /spend-policies first') as Error & { status?: number }
      err.status = 400
      throw err
    }
    policy = saved.policy
  }

  // ② 预测智能账户地址（与 createAutoRenew 同一路径）
  const predictedAccount = await predictAccount(chain, sub as Address, 0n)

  // ③ L12 自愈：链上已有 slot 0 的 KeelSessionValidator → 先撤销再重试。
  if (await hasOnChainSession(predictedAccount, chain)) {
    const oldSessionId = await resolveExistingSessionId(sub, 0, 0, predictedAccount, chain)
    if (!oldSessionId) {
      const err = new Error(
        'smart account has an existing on-chain session that cannot be auto-revoked — please contact support',
      ) as Error & { status?: number }
      err.status = 409
      throw err
    }
    const { userOpHash } = await buildDisableUserOpDraft(predictedAccount, oldSessionId, chain)
    log.info(`[aa-spend] on-chain session residue — revoke first: chain=${chain} sub=${sub} account=${predictedAccount}`)
    return {
      needsSessionRevoke: true,
      accountAddress: predictedAccount,
      accountDeployed: true,
      disableSessionId: oldSessionId,
      disableUserOpHash: userOpHash,
      sessionId: '',
      sessionSigner: '',
      digest: '',
      validUntil: '',
    }
  }

  // ④ session key 自持（网关生成，只把 signer 地址交给 relay）
  const now = Math.floor(Date.now() / 1000)
  const validUntil = policy.validUntil > 0 ? policy.validUntil : now + config.aaAutoRenewSessionDays * 86400
  const permissions = spendSessionPermissions(policy, chain)
  const sessionKey = generatePrivateKey()
  const sessionSignerAddress = privateKeyToAccount(sessionKey).address
  const relay = await relayRequest('/v1/wallet/session', {
    chain: relayChainFor(chain),
    product: AA_RELAY_PRODUCT,
    owner: p.subscriber,
    permissions,
    validUntil,
    signer: sessionSignerAddress,
  })
  if (String(relay.signer).toLowerCase() !== sessionSignerAddress.toLowerCase()) {
    throw new Error(
      `session relay ignored client signer (expected ${sessionSignerAddress}, got ${relay.signer})`,
    )
  }
  const accountAddress = relay.accountAddress as string
  const sessionId = relay.sessionId as string

  // ⑤ 部署智能账户：同 createAutoRenew（有 deployer key 先代部署，否则 enable op 自带 factory）
  const accountDeployed =
    (await isAccountDeployed(chain, accountAddress as Address)) ||
    (config.aaDeployerPrivateKey
      ? await ensureAccountDeployed(accountAddress as Address, sub as Address, chain)
      : false)

  // ⑥ 本地编码 enable callData + 构造 owner 待签名 op（root 通道，非 ENABLE 模式）
  const sessionPolicy: KeelSessionPolicy = {
    network: 'evm',
    sessionId,
    signer: sessionSignerAddress as Address,
    validAfter: 0n,
    validUntil: BigInt(validUntil),
    permissions,
  }
  const draft = await buildOwnerEnable({
    chain,
    owner: sub as Address,
    account: accountAddress as Address,
    enableCallData: keelEnableCallData({
      chain,
      account: accountAddress as Address,
      policy: sessionPolicy,
      slot: 0,
    }),
    slot: 0,
    ...(accountDeployed ? {} : { deploy: true }),
    gas: { ...AA_GAS, ...(await estimateKeelFees(chain)) },
  })

  // ⑦ 登记（pending，待用户签名确认；同一 (subscriber, chain) 覆盖）
  const encKey = encryptApiKey(sessionKey, config.masterEncryptionKey)
  await pool.query(
    `INSERT INTO aa_spend_sessions
       (subscriber, chain, account_address, session_id, session_signer, session_key_enc,
        policy_json, slot, module_version, enable_draft_json, status, valid_until, updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,0,'v1',$8::jsonb,'pending',$9,NOW())
     ON CONFLICT (subscriber, chain) DO UPDATE SET
       account_address = EXCLUDED.account_address,
       session_id = EXCLUDED.session_id,
       session_signer = EXCLUDED.session_signer,
       session_key_enc = EXCLUDED.session_key_enc,
       policy_json = EXCLUDED.policy_json,
       slot = EXCLUDED.slot,
       module_version = EXCLUDED.module_version,
       enable_draft_json = EXCLUDED.enable_draft_json,
       status = 'pending',
       valid_until = EXCLUDED.valid_until,
       updated_at = NOW()`,
    [
      sub,
      chain,
      accountAddress.toLowerCase(),
      sessionId,
      sessionSignerAddress.toLowerCase(),
      encKey,
      stringifyPolicy(sessionPolicy),
      stringifyOwnerDraft(draft),
      validUntil,
    ],
  )
  log.info(`[aa-spend] session created: chain=${chain} sub=${sub} account=${accountAddress} session=${sessionId.slice(0, 10)}…`)

  return {
    accountAddress,
    accountDeployed,
    sessionId,
    sessionSigner: sessionSignerAddress,
    digest: draft.userOpHash,
    validUntil: String(validUntil),
  }
}

export interface ConfirmSpendSessionParams {
  subscriber: string
  chain?: string
  /** 前端对 digest 的裸 ECDSA 签名（eth_sign 语义，65 字节）。 */
  ownerSignature: string
}

/**
 * confirm：把 owner 签名填进 enable 时冻结的 op → 提交上链。
 * v1 是单签名（root validator 裸验签），不需要 session key 参与 enable 签名。
 */
export async function confirmSpendSession(p: ConfirmSpendSessionParams): Promise<{
  userOpHash: string
  txHash: string | null
  receiptSuccess: boolean
}> {
  if (!isAutoRenewEnabled()) throw new Error('Session authorization (ERC-4337) not enabled on this gateway')
  const chain = resolveAutoRenewChain(p.chain)
  const pool = getPool()
  const sub = p.subscriber.toLowerCase()

  const { rows } = await pool.query(
    `SELECT session_id, enable_draft_json
       FROM aa_spend_sessions
      WHERE subscriber = $1 AND chain = $2 AND status = 'pending'
      LIMIT 1`,
    [sub, chain],
  )
  if (!rows[0]) throw new Error('no pending spend session (call create first)')
  const row = rows[0]
  if (!row.enable_draft_json) {
    const err = new Error(
      'pending session was created by the legacy (v0) session module — call create again to re-authorize',
    ) as Error & { status?: number }
    err.status = 409
    throw err
  }
  const draft = parseOwnerDraft(row.enable_draft_json)
  const result = await submitUserOp({ ...draft.op, signature: p.ownerSignature }, { pollMs: 150_000, chain })

  const receiptSuccess = result.status === 'confirmed' && Boolean(result.receipt?.success)
  await pool.query(
    `UPDATE aa_spend_sessions
        SET status = $3, updated_at = NOW()
      WHERE subscriber = $1 AND chain = $2`,
    [sub, chain, receiptSuccess ? 'enabled' : 'pending'],
  ).catch(() => { /* 表缺失时仅影响状态展示 */ })
  log.info(`[aa-spend] confirm: chain=${chain} sub=${sub} success=${receiptSuccess} op=${result?.userOpHash}`)
  return {
    userOpHash: result?.userOpHash as string,
    txHash: result?.receipt?.txHash ?? null,
    receiptSuccess,
  }
}

/** 查询按次 session 授权状态（前端展示：是否已授权 / 到期时间）。 */
export async function getSpendSession(subscriber: string): Promise<Array<{
  chain: string
  accountAddress: string
  status: string
  validUntil: number
  sessionSigner: string
}>> {
  const { rows } = await getPool().query(
    `SELECT chain, account_address, status, valid_until, session_signer
       FROM aa_spend_sessions WHERE subscriber = $1 ORDER BY chain`,
    [subscriber.toLowerCase()],
  ).catch(() => ({ rows: [] as any[] }))
  return rows.map((r) => ({
    chain: String(r.chain),
    accountAddress: String(r.account_address),
    status: String(r.status),
    validUntil: Number(r.valid_until ?? 0),
    sessionSigner: String(r.session_signer),
  }))
}

export interface PrepareSpendSessionRevokeParams {
  subscriber: string
  chain?: string
}

/**
 * 按次 session 撤销 ①：冻结撤销 UserOp（两段 batch）并返回 owner 待签 digest。
 *
 * 只认 v1 行：v0（旧 session module）没有 slot，链上定位不到，按 Keel 口径只能
 * 让用户重新授权一次后由 v1 覆盖。digest 里绑定 nonce/gas，必须在此时冻结。
 */
export async function prepareSpendSessionRevoke(p: PrepareSpendSessionRevokeParams): Promise<{
  accountAddress: string
  sessionId: string
  digest: string
  validUntil: number
}> {
  if (!isAutoRenewEnabled()) throw new Error('Session authorization (ERC-4337) not enabled on this gateway')
  const chain = resolveAutoRenewChain(p.chain)
  const sub = p.subscriber.toLowerCase()
  const pool = getPool()

  const { rows } = await pool.query(
    `SELECT account_address, session_id, valid_until, module_version
       FROM aa_spend_sessions
      WHERE subscriber = $1 AND chain = $2 AND status IN ('enabled','pending')
      LIMIT 1`,
    [sub, chain],
  )
  const row = rows[0]
  if (!row) {
    const err = new Error('no spend session to revoke on this chain') as Error & { status?: number }
    err.status = 404
    throw err
  }
  if (String(row.module_version) !== 'v1') {
    const err = new Error(
      'session was created by the legacy (v0) module and cannot be located on-chain — authorize again to migrate it to v1',
    ) as Error & { status?: number }
    err.status = 409
    throw err
  }

  const draft = await buildDisableUserOpDraft(String(row.account_address), String(row.session_id), chain)
  await pool.query(
    `UPDATE aa_spend_sessions SET revoke_draft_json = $3::jsonb, updated_at = NOW()
      WHERE subscriber = $1 AND chain = $2`,
    [sub, chain, stringifyOwnerDraft(draft)],
  )
  log.info(`[aa-spend] revoke prepared: chain=${chain} sub=${sub} session=${String(row.session_id).slice(0, 10)}…`)
  return {
    accountAddress: String(row.account_address),
    sessionId: String(row.session_id),
    digest: draft.userOpHash,
    validUntil: Number(row.valid_until ?? 0),
  }
}

export interface RevokeSpendSessionParams {
  subscriber: string
  chain?: string
  /** owner 对 prepare 返回 digest 的裸 ECDSA 签名（65 字节）。 */
  ownerSignature: string
  /** prepare 返回的 digest；传入时用于校验期间链上状态是否已变化。 */
  userOpHash?: string
}

/**
 * 按次 session 撤销 ②：把 owner 签名填进冻结的 op → 广播上链。
 * 成功后停用登记行并抹掉本地加密的 session key（不留可用凭证）。
 */
export async function revokeSpendSession(p: RevokeSpendSessionParams): Promise<{
  revoked: boolean
  userOpHash: string
  txHash: string | null
}> {
  if (!isAutoRenewEnabled()) throw new Error('Session authorization (ERC-4337) not enabled on this gateway')
  const chain = resolveAutoRenewChain(p.chain)
  const sub = p.subscriber.toLowerCase()
  const pool = getPool()

  const { rows } = await pool.query(
    `SELECT session_id, revoke_draft_json, status
       FROM aa_spend_sessions
      WHERE subscriber = $1 AND chain = $2
      LIMIT 1`,
    [sub, chain],
  )
  const row = rows[0]
  if (!row || row.status === 'disabled') {
    const err = new Error('no active spend session to revoke on this chain') as Error & { status?: number }
    err.status = 404
    throw err
  }
  if (!row.revoke_draft_json) {
    const err = new Error(
      'revoke draft missing — call POST /spend-policy/session/revoke without ownerSignature first',
    ) as Error & { status?: number }
    err.status = 409
    throw err
  }
  const draft = parseOwnerDraft(row.revoke_draft_json)
  if (p.userOpHash && draft.userOpHash.toLowerCase() !== p.userOpHash.toLowerCase()) {
    const err = new Error('session state changed since the revoke request was prepared — retry') as Error & { status?: number }
    err.status = 409
    throw err
  }

  const result = await submitUserOp({ ...draft.op, signature: p.ownerSignature }, { pollMs: 150_000, chain })
  const revoked = result.status === 'confirmed' && Boolean(result.receipt?.success)
  if (revoked) {
    await pool.query(
      `UPDATE aa_spend_sessions
          SET status = 'disabled', session_key_enc = '', revoke_draft_json = NULL, updated_at = NOW()
        WHERE subscriber = $1 AND chain = $2`,
      [sub, chain],
    )
  }
  log.info(
    `[aa-spend] revoke: chain=${chain} sub=${sub} success=${revoked} op=${result?.userOpHash}`,
  )
  return {
    revoked,
    userOpHash: result?.userOpHash as string,
    txHash: result?.receipt?.txHash ?? null,
  }
}

/** status：用户的自动续订登记列表（含订阅/计划/资金视图，供前端展示与充值引导） */
export async function listAutoRenew(subscriber: string): Promise<any[]> {
  const { rows } = await getPool().query(
    `SELECT ar.agent_id, ar.plan_id, ar.chain, ar.account_address, ar.current_subscription_id, ar.rail,
            ar.current_fiat_subscription_id,
            ar.session_id, ar.session_signer, ar.renew_status, ar.renew_count,
            ar.renew_fail_count, ar.paused_reason, ar.paused_at,
            ar.last_renew_at, ar.last_renew_tx, ar.last_renew_err, ar.created_at, ar.updated_at,
            cs.status AS sub_status, cs.started_at AS sub_started_at, cs.expires_at AS sub_expires_at, cs.amount_wei,
            fs.status AS fiat_status, fs.starts_at AS fiat_starts_at, fs.expires_at AS fiat_expires_at,
            fs.period AS fiat_period,
            sp.price AS plan_price, sp.period AS plan_period
     FROM aa_auto_renew ar
     LEFT JOIN chain_subscriptions cs
       ON cs.subscription_id = ar.current_subscription_id AND cs.chain = ar.chain
     LEFT JOIN fiat_subscriptions fs ON fs.id = ar.current_fiat_subscription_id
     LEFT JOIN subscription_plans sp
       ON sp.plan_id = ar.plan_id AND sp.chain = ar.chain
     WHERE ar.subscriber = $1
     ORDER BY ar.updated_at DESC`,
    [subscriber.toLowerCase()],
  )
  return rows
}
