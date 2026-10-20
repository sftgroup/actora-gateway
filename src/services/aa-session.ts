// ---------------------------------------------------------------------------
// Actora Gateway — ERC-4337 自动续订会话生命周期（用户操作）
// ---------------------------------------------------------------------------
// 用户对某个订阅开启自动续订：网关经 infraX aa-relay 创建 ERC-4337 Session
// Key（Kernel v3 智能账户 + Session Module）。用户 EOA 一次授权（ENABLE-mode
// UserOp，eth_sign 裸 ECDSA digest）后，服务端在订阅到期前用 session key 签发
// UserOp 自动续订（见 aa-renewal）。
//
// 两条轨道（rail，见 migration 037）：
//   · chain —— 链上订阅：调用 SubscriptionManager.subscribe(planId)，订阅锚点在
//     chain_subscriptions，price 取自 subscription_plans；
//   · x402  —— App 内 escrow 托管订阅：调用 InfraXEscrow.deposit() 充一期价格，
//     网关按 Deposited 事件入账并续期（payments-bridge.subscribeX402），锚点在
//     fiat_subscriptions。**付款方是智能账户**：JWT 主体是 owner EOA，而
//     fiat_subscriptions.subscriber 是派生智能账户地址，两者需按同一人判定
//     （复用 aa-account.predictSmartAccount 的派生规则）。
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
  toFunctionSelector,
  type Address,
  type Hex,
} from 'viem'
import { getPool } from '../lib/db'
import { config } from '../config'
import { encryptApiKey, decryptApiKey } from '../lib/crypto'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { ZERO_ADDRESS } from '../lib/constants'
import { log } from './chain-data-reader'
import { x402ChainKey } from './chain-config'
import {
  AA_CHAINS,
  AA_GAS,
  AA_RELAY_PRODUCT,
  ERC20_APPROVE_SELECTOR,
  ESCROW_DEPOSIT_SELECTOR,
  SUBSCRIBE_SELECTOR,
  aaChainSupported,
  aaPublicClient,
  estimateFees,
  escrowFor,
  getAaChainConfig,
  isAaChain,
  isAutoRenewEnabled,
  loadAaSdk,
  parsePolicy,
  relayChainFor,
  relayRequest,
  stringifyPolicy,
  submitUserOp,
  subscriptionManagerFor,
  type AaChain,
} from '../lib/aa-relay'
import {
  ensureAccountDeployed,
  hasOnChainSession,
  predictSmartAccount,
  resolveExistingSessionId,
} from './aa-account'

/** 续订轨道：chain = 链上 SubscriptionManager；x402 = escrow 充值 + 链下记账 */
export type AutoRenewRail = 'chain' | 'x402'

/** 默认续订链（既有客户端未传 chain 时的兼容值）。 */
export const DEFAULT_AA_CHAIN: AaChain = 'bsc'

/**
 * 解析并校验目标链：
 *   ① 必须是已知链（AA_CHAINS）；
 *   ② 必须已部署 AA 栈（EntryPoint/Kernel/validator/session module 齐全）。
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
      `auto-renew is not available on '${c}': AA infrastructure (EntryPoint / Kernel / validator / session module) is not configured`,
    ) as Error & { status?: number }
    err.status = 422
    throw err
  }
  return c
}

/**
 * SubscriptionManager.owner() selector —— ENABLE-mode 良性调用（无副作用 view）。
 * aa-sdk buildEnableSessionUserOp 默认 benignCall={target:账户自身,data:'0x'}，不在
 * 会话白名单内 → Session Module 校验失败（FailedOp AA24 signature error）。修复 =
 * 白名单增加本条 permission + benignCall=SM.owner()（链上探针验证通过，见
 * scripts/aa-benignfix-probe.mjs；confirm 纯授权不扣费）。
 */
const OWNER_SELECTOR: Hex = toFunctionSelector('owner()')

// ============================================================================
// 轨 A：ERC-20 计价订阅（USDC/USDT）与 session 授权
// ============================================================================
// 链路事实（三条叠加，决定了下面唯一可行的形态）：
//   1. 合约是 pull：SubscriptionManager.subscribe() 对 ERC-20 计划做
//      `safeTransferFrom(msg.sender, …, plan.price)`（contracts L265），且强制
//      `msg.value == 0`（L229）⇒ 智能账户必须先给 SubscriptionManager 授信；
//   2. session key **不能调 transferFrom**（`0x23b872dd` 链上被拒，防绕过）⇒ 授信只能
//      通过 `approve` 表达，而 approve 必须由某个 UserOp 执行；
//   3. SDK `buildSessionUserOp` **只接受单笔 call**（无批量）⇒ 无法「同一笔里 approve +
//      subscribe」。
// 故采用**方案 1（一次性授信）**：把 approve 放进 ENABLE-mode UserOp 里那**唯一一笔**良性
// 调用（原生币计划那笔是 SM.owner()），于是「授权 + 开 session」一次完成，续订期退回
// **单笔 subscribe**（与原生币路径同形、无额外 gas）。逐次 approve（方案 2）需要每次两笔
// UserOp，relay 服务费与 gas 翻倍，故未采用。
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

/**
 * ENABLE-mode UserOp 内执行的那一笔调用。**必须命中即将生效的策略白名单**，否则 Session
 * Module 校验失败 → FailedOp AA24；且 enable 与 confirm 两处必须逐字节一致，否则重建 draft
 * 的 digest 与用户签名失配（409）。
 *   · 原生币计划：`SubscriptionManager.owner()`（无副作用，历史口径）
 *   · ERC-20 计划：`token.approve(SubscriptionManager, cap)` —— 同一次 enable 里顺手完成
 *     一次性授信（金额受 `tokenLimits` 单笔/日累计链上约束）
 */
export function enableCallFor(
  chain: string,
  payToken: string | null | undefined,
  planPriceWei: bigint,
): { target: Address; value: bigint; data: Hex } {
  if (!isTokenPlan(payToken)) {
    // 原生币计划：SubscriptionManager.owner()（无副作用，历史口径）
    return { target: subscriptionManagerFor(chain), value: 0n, data: OWNER_SELECTOR }
  }
  return approveCall(chain, String(payToken), erc20ApproveCap(planPriceWei))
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
//       - escrow.deposit（x402）：同上；
//       - ERC-20 一次性授信：按 token 汇总额度（Σ price × 最大续订次数）。ENABLE-mode
//         只有一笔良性调用 ⇒ 同一 session 只能预授信一个 token，第二个 token 显式 422。
//   · 新增计划 = 策略变更 ⇒ 必须 revoke 旧 session 后重建（复用 needsSessionRevoke 流程）。
// ============================================================================

/** 聚合策略的计划维度条目。 */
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
    `SELECT ar.plan_id, ar.rail, sp.price, sp.pay_token
     FROM aa_auto_renew ar
     JOIN subscription_plans sp ON sp.plan_id = ar.plan_id AND sp.chain = ar.chain
     WHERE ar.subscriber = $1 AND ar.chain = $2 AND ar.renew_status IN ('enabled', 'pending')
     ORDER BY ar.plan_id`,
    [subscriber.toLowerCase(), chain],
  )
  const byPlan = new Map<number, RenewPlanEntry>()
  for (const r of rows) {
    byPlan.set(Number(r.plan_id), {
      planId: Number(r.plan_id),
      priceWei: BigInt(String(r.price)),
      payToken: r.pay_token ?? null,
      rail: r.rail === 'x402' ? 'x402' : 'chain',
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
 * ENABLE-mode 的唯一一笔良性调用（enable 与 confirm 必须逐字节一致）：
 *   · 计划集合含 ERC-20 计划 → `token.approve(SM, 聚合额度)`（顺带完成一次性授信）；
 *   · 全是原生币计划 → `SM.owner()`。
 */
export function sessionBenignCall(
  chain: string,
  plans: RenewPlanEntry[],
): { target: Address; value: bigint; data: Hex } {
  const caps = tokenApproveCaps(plans)
  if (caps.size === 0) return enableCallFor(chain, null, 0n)
  const [token, cap] = [...caps.entries()][0]!
  return approveCall(chain, token, cap)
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
  const x402Plans = plans.filter((p) => p.rail === 'x402')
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
  // ③ benignCall = SM.owner() 时必须有对应白名单条目
  if (caps.size === 0) {
    permissions.push({
      targets: [subscriptionManagerFor(chain)],
      selectors: [OWNER_SELECTOR],
      valueLimit: 0n,
      countLimit: 1,
      dailyLimit: 0n,
    })
  }
  // ④ x402：escrow.deposit()
  if (x402Plans.length > 0) {
    const escrow = escrowFor(chain)
    if (!escrow) {
      throw new Error(
        `x402 escrow address is not configured on '${chain}' (X402_<CHAIN>_ESCROW_ADDRESS missing)`,
      )
    }
    permissions.push({
      targets: [escrow],
      selectors: [ESCROW_DEPOSIT_SELECTOR],
      valueLimit: x402Plans.reduce((m, p) => (p.priceWei > m ? p.priceWei : m), 0n),
      countLimit: config.aaAutoRenewMaxCount * x402Plans.length,
      dailyLimit: x402Plans.reduce((s, p) => s + p.priceWei, 0n),
    })
  }
  return permissions
}

// ============================================================================
// L12：链上 session 残留检测 + 撤销 UserOp（Kernel v3 单 session 结构自愈）
// 根因：Kernel v3 同一时刻只绑定一个 session validator；若账户链上仍有旧
// session（disable 未上链 / 登记被清但链上未撤销），再次 enableSession 覆盖
// 会被拒（bundler tracer 显示 Session Module isValidSignature revert）。
// 自愈 = enable 前探测残留 → 构造 disable UserOp（owner 签名上链撤销）→ 再 enable。
// disable UserOp 为 root nonce key + owner ECDSA 签名（非 ENABLE-mode），
// 会推进账户 currentNonce —— 因此必须在 enable digest 生成之前完成撤销。
// ============================================================================

/**
 * 构造撤销旧 session 的 UserOp draft（未签名，三段批量）——
 * 用 @0xinfrax/aa-sdk@0.1.2 buildDisableSessionUserOp（AA-7 实证编码）：
 *   execute(BATCH, [disableSession(sessionId)@module,        // 直接删 session 记录
 *                   uninstallModule(VALIDATOR, module, …),   // 卸载 session validator
 *                   self.invalidateNonce(currentNonce + 1)]) // 推进 currentNonce
 * 三段缺一不可（2026-08-20 infraX 契约更新，见 aa-relay-session-rollover-fix-infrax.md §2.4/§2.5）：
 *   - 已部署 Session Module 的 onUninstall 为空实现 → uninstall 的 deInitData 不删
 *     session 记录，必须显式 disableSession（否则撤销重装后旧 session key 仍可验证）；
 *   - 撤销必须推进 currentNonce（invalidateNonce），否则紧接着的 enable 重装会因
 *     Kernel ValidationManager 的 validationConfig[vId].nonce 残留 revert InvalidNonce（AA23）。
 * 注意 Kernel v3 没有独立的 executeBatch 函数，批量走 execute(execMode=BATCH, …)。
 * ⚠️ EIP-712 digest 绑定构建时 nonce/gas —— gas 估算后再调用本函数（传入 gas）
 * 以重算 userOpHash，再交给 owner 签名。
 */
async function buildDisableUserOpDraft(
  accountAddress: string,
  sessionId: string,
  chain: AaChain = DEFAULT_AA_CHAIN,
): Promise<{ op: any; userOpHash: string }> {
  const aa = await loadAaSdk()
  const cfg = getAaChainConfig(chain)
  const fees = await estimateFees(chain)
  const draft = await aa.buildDisableSessionUserOp({
    client: aaPublicClient(chain),
    chainConfig: cfg,
    account: accountAddress as Address,
    sessionId,
    gas: {
      callGasLimit: AA_GAS.callGasLimit,
      verificationGasLimit: AA_GAS.verificationGasLimit,
      preVerificationGas: AA_GAS.preVerificationGas,
      maxFeePerGas: fees.maxFeePerGas,
      maxPriorityFeePerGas: fees.maxPriorityFeePerGas,
    },
  })
  return { op: draft.op, userOpHash: draft.userOpHash }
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
    `SELECT account_address, session_id FROM aa_auto_renew
     WHERE subscriber = $1 AND agent_id = $2 AND plan_id = $3 AND chain = $4`,
    [p.subscriber.toLowerCase(), p.agentId, p.planId, chain],
  )
  const row = rows[0]
  // DB 优先；登记表行缺失（历史残留场景）时回退到 enable 响应的兜底参数。
  // 完整性仍由重建 draft 的 userOpHash 比对保证：签名绑定 op，sessionId 传错则哈希失配 → 409。
  const accountAddress = row?.account_address ?? p.accountAddress
  const sessionId = row?.session_id ?? p.sessionId
  if (!accountAddress || !sessionId) {
    const err = new Error('no session to revoke (call enable or disable first)') as Error & { status?: number }
    err.status = 404
    throw err
  }
  const { op, userOpHash } = await buildDisableUserOpDraft(String(accountAddress), String(sessionId), chain)
  if (userOpHash.toLowerCase() !== p.disableUserOpHash.toLowerCase()) {
    const err = new Error('session state changed since the revoke request was prepared — retry enable') as Error & {
      status?: number
    }
    err.status = 409
    throw err
  }
  // 对齐 infraX 2026-08-20 会话接口：撤销上链走 POST /v1/wallet/session/revoke
  // （submitSignedOp 统一流程：owner 派生账户校验 + 签名校验 + userOpHash 一致性 +
  //  A-10 escrow 计费 + 广播 + 结算）。op 无需预置 signature，relay 侧注入 owner 签名。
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
  /**
   * 当前生效订阅（开启自动续订的对象）：
   * rail='chain' → chain_subscriptions.subscription_id；
   * rail='x402'  → fiat_subscriptions.id（App 内 escrow 托管订阅）。
   */
  subscriptionId: number
  /** 一期价格（wei）。rail='x402' 可省略，由网关按 subscription_plans.price 自取 */
  planPriceWei?: string
  /** 续订轨道（缺省 'chain'） */
  rail?: AutoRenewRail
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
  const rail: AutoRenewRail = p.rail === 'x402' ? 'x402' : 'chain'
  // 目标链：必须已部署 AA 栈（否则 422），且后面的所有查询都按它限定
  const chain = resolveAutoRenewChain(p.chain)
  // x402 的链下记账走 @0xinfrax/payments，其 x402 结算链由 X402_CHAIN 单一指定 →
  // 与结算链不一致的链会在错误的链上充值、却按另一条链记账，直接拒绝。
  const x402Chain = x402ChainKey()
  if (rail === 'x402' && chain !== x402Chain) {
    const err = new Error(`x402 rail is only supported on ${x402Chain} (got '${chain}')`) as Error & { status?: number }
    err.status = 422
    throw err
  }

  // ① 校验订阅归属 + 计划一致性（两条轨道的锚点表不同，且都**按链**限定 ——
  //    多链下 subscription_id / plan_id 只在链内唯一）
  let currentFiatSubscriptionId: number | null = null
  if (rail === 'x402') {
    // App 内订阅的付款方是智能账户（escrow 事件的 user），而 JWT 主体是 owner EOA
    // → fiat_subscriptions.subscriber 两个归属都要接受（派生规则与 Agent 放行一致）
    const predicted = await predictSmartAccount(p.subscriber, chain)
    const subjects = [p.subscriber.toLowerCase(), ...(predicted ? [predicted] : [])]
    const subRes = await pool.query(
      `SELECT id, subscriber, agent_id, plan_id, status FROM fiat_subscriptions
       WHERE id = $1 AND provider = 'x402'`,
      [p.subscriptionId],
    )
    const sub = subRes.rows[0]
    if (!sub) throw new Error(`x402 subscription #${p.subscriptionId} not found`)
    if (!subjects.includes(String(sub.subscriber).toLowerCase())) {
      throw new Error('subscription does not belong to this wallet')
    }
    if (Number(sub.agent_id) !== p.agentId) throw new Error('subscription does not belong to this agent')
    if (Number(sub.plan_id) !== p.planId) throw new Error('subscription plan mismatch (sub vs provided)')
    if (String(sub.status) !== 'active') throw new Error('subscription is not active')
    currentFiatSubscriptionId = Number(sub.id)
  } else {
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
  }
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
  // 轨 A（ERC-20 计价订阅）：chain 轨道经「一次性 approve + 合约 pull」扣款，已支持；
  // x402 轨道是向 escrow 充入**原生币**并按 Deposited 事件记账，ERC-20 计划语义不成立
  // ⇒ 明确 422，绝不静默按错误的资产扣款。
  const tokenPlan = isTokenPlan(plan.pay_token)
  if (tokenPlan && rail === 'x402') {
    const err = new Error(
      'ERC-20 priced plans are only supported on the chain rail (the x402 rail tops up the native escrow)',
    ) as Error & { status?: number }
    err.status = 422
    throw err
  }
  const planPriceWei = String(plan.price)

  // ② 预测智能账户地址（owner + salt 0 + kernel v3.0-beta，与 aa-relay 一致；
  //    ensureAccountDeployed 后续会复算并校验 relay 返回地址一致）
  const aa = await loadAaSdk()
  const cfg = getAaChainConfig(chain)
  const { factoryData } = aa.encodeKernelFactoryData(cfg, p.subscriber as Address, 0n, cfg.kernelVersion)
  const predictedAccount = (await aa.predictWithFactoryGetAddress(cfg, factoryData)) as string

  // ③ L12 自愈：账户链上已绑定旧 session（Kernel v3 单 session，enableSession
  //    覆盖被拒 → FailedOp AA23/AA24）。先返回撤销 draft 由前端签名上链，再重试
  //    enable。disable UserOp 推进 currentNonce，故必须在本次 digest 生成前撤销。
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
  if (rail === 'x402' && !escrowFor(chain)) {
    throw new Error(`x402 escrow address is not configured on '${chain}' (X402_<CHAIN>_ESCROW_ADDRESS missing)`)
  }
  // 方案 A：策略按该 (subscriber, chain) 上全部启用计划聚合（不只是本次计划）
  const planSet = await loadRenewPlanSet(p.subscriber, chain, {
    planId: p.planId,
    priceWei,
    payToken: plan.pay_token ?? null,
    rail,
  })
  const permissions = buildSessionPermissions(chain, planSet)
  const benignCall = sessionBenignCall(chain, planSet)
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
  // 旧服务会忽略 signer 并返回自己生成的 key：地址不一致时 ENABLE 必报 AA24，
  // 这里直接失败，避免把用户引到「签名无效」的错误排查方向。
  if (String(relay.signer).toLowerCase() !== sessionSignerAddress.toLowerCase()) {
    throw new Error(
      `session relay ignored client signer (expected ${sessionSignerAddress}, got ${relay.signer})`,
    )
  }
  const sessionSigner = sessionSignerAddress

  // ⑤ 部署智能账户（digest 依赖已部署账户的 currentNonce）
  const accountDeployed = await ensureAccountDeployed(accountAddress as Address, p.subscriber as Address, chain)

  // ⑥ 重建 policy + 构造 ENABLE draft → digest（owner 需签名）
  const policy = {
    network: 'evm',
    sessionId,
    signer: sessionSigner as Address,
    validAfter: 0n,
    validUntil: BigInt(validUntil),
    permissions,
  }
  const draft = await aa.buildEnableSessionUserOp({
    client: aaPublicClient(chain),
    chainConfig: cfg,
    account: accountAddress as Address,
    policy,
    benignCall,
    gas: { ...AA_GAS, ...(await estimateFees(chain)) },
  })

  // ⑦ 登记 aa_auto_renew（pending，待用户签名确认；同一 (链, 套餐) 重复开启时覆盖为最新 session）
  //    current_subscription_id / current_fiat_subscription_id 按轨道二选一（另一个置 NULL，
  //    避免 listAutoRenew 的 LEFT JOIN 命中错误轨道的锚点表）。
  const encKey = encryptApiKey(sessionKey, config.masterEncryptionKey)
  await pool.query(
    `INSERT INTO aa_auto_renew
       (subscriber, agent_id, plan_id, chain, account_address, current_subscription_id, rail,
        current_fiat_subscription_id, session_id, session_signer, session_key_enc,
        policy_json, renew_status, updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,'pending',NOW())
     ON CONFLICT (subscriber, agent_id, plan_id, chain) DO UPDATE SET
       account_address = EXCLUDED.account_address,
       current_subscription_id = EXCLUDED.current_subscription_id,
       rail = EXCLUDED.rail,
       current_fiat_subscription_id = EXCLUDED.current_fiat_subscription_id,
       session_id = EXCLUDED.session_id,
       session_signer = EXCLUDED.session_signer,
       session_key_enc = EXCLUDED.session_key_enc,
       policy_json = EXCLUDED.policy_json,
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
      rail === 'chain' ? p.subscriptionId : null,
      rail,
      currentFiatSubscriptionId,
      sessionId,
      sessionSigner.toLowerCase(),
      encKey,
      stringifyPolicy(policy),
    ],
  )
  // 方案 A：session 在 (subscriber, chain) 维度共享 —— 把新 session 写回该链所有
  // enabled/pending 登记行，并统一置 pending（链上 ENABLE 确认后由 confirm 一起置 enabled）。
  // 只动 session 四列 + 状态，不动各计划的续订锚点（current_subscription_id 等）。
  await pool.query(
    `UPDATE aa_auto_renew
        SET account_address = $3, session_id = $4, session_signer = $5, session_key_enc = $6,
            policy_json = $7::jsonb, renew_status = 'pending', last_renew_err = NULL,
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
    ],
  )
  log.info(
    `[aa-session] session created: rail=${rail} chain=${chain} sub=${p.subscriber} plan=${p.planId} plans=${planSet.length} account=${accountAddress} session=${sessionId.slice(0, 10)}…`,
  )

  return {
    accountAddress,
    accountDeployed,
    sessionId,
    sessionSigner,
    digest: draft.digest as string,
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

/** confirm：服务端重建 draft + session key 签 userOpHash → aa-relay 上链授权 */
export async function confirmAutoRenew(p: ConfirmAutoRenewParams): Promise<{
  userOpHash: string
  txHash: string | null
  receiptSuccess: boolean
}> {
  if (!isAutoRenewEnabled()) throw new Error('Auto-renew (ERC-4337) not enabled on this gateway')
  const chain = resolveAutoRenewChain(p.chain)
  const pool = getPool()
  const { rows } = await pool.query(
    `SELECT account_address, session_id, session_signer, session_key_enc, policy_json, rail
     FROM aa_auto_renew
     WHERE subscriber = $1 AND agent_id = $2 AND plan_id = $3 AND chain = $4 AND renew_status = 'pending'
     ORDER BY updated_at DESC LIMIT 1`,
    [p.subscriber.toLowerCase(), p.agentId, p.planId, chain],
  )
  if (!rows[0]) throw new Error('no pending auto-renew session (call enable first)')
  const row = rows[0]

  // 方案 A：良性调用由**聚合后的计划集合**决定（含 ERC-20 汇总额度），必须与
  // createAutoRenew 读到同一集合，否则重建的 callData 与用户已签名的 digest 失配（409）。
  const planRes = await pool.query(
    `SELECT pay_token, price FROM subscription_plans WHERE plan_id = $1 AND chain = $2`,
    [p.planId, chain],
  )
  if (!planRes.rows[0]) throw new Error(`plan #${p.planId} not found on ${chain}`)
  const planRow = planRes.rows[0]
  const planSet = await loadRenewPlanSet(p.subscriber, chain, {
    planId: p.planId,
    priceWei: BigInt(String(planRow.price)),
    payToken: planRow.pay_token ?? null,
    rail: row.rail === 'x402' ? 'x402' : 'chain',
  })

  const aa = await loadAaSdk()
  const cfg = getAaChainConfig(chain)
  const policy = parsePolicy(row.policy_json)
  const draft = await aa.buildEnableSessionUserOp({
    client: aaPublicClient(chain),
    chainConfig: cfg,
    account: row.account_address as Address,
    policy,
    // 与 createAutoRenew 一致的良性调用，否则重建的 UserOp 执行调用不在白名单 →
    // FailedOp AA24；digest 亦因 callData 不同而失配。
    benignCall: sessionBenignCall(chain, planSet),
    gas: { ...AA_GAS, ...(await estimateFees(chain)) },
  })
  const sessionKey = decryptApiKey(row.session_key_enc, config.masterEncryptionKey)
  const agentSigner = new aa.PrivateKeySigner(sessionKey)
  // owner 签名由前端提供（eth_sign 裸 ECDSA）；服务端仅代理注入，不接触 owner 私钥
  const ownerSigner = {
    type: 'external-wallet' as const,
    address: p.subscriber as Address,
    signUserOp: async () => p.ownerSignature as Hex,
    signMessage: async () => p.ownerSignature as Hex,
  }
  const op = await aa.signEnableUserOp({ chainConfig: cfg, draft, ownerSigner, agentSigner })
  // 异步提交 + 轮询（wait:false → 202 + userOpHash），解耦 enable 长连接（infraX REQ-3 口径）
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
    // 链上撤销 draft：owner 签名后调 POST /billing/auto-renew/revoke 上链
    if (accountAddress && sessionId) {
      const draft = await buildDisableUserOpDraft(accountAddress, sessionId, chain)
      disableUserOpHash = draft.userOpHash
    }
  } catch {
    // 本地停用已生效；链上撤销需要 owner 签名上链，可后续处理
  }
  log.info(`[aa-session] disabled: chain=${chain} sub=${p.subscriber} plan=${p.planId}`)
  return { disableCallData, disableUserOpHash, accountAddress, sessionId }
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
