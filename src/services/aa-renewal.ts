// ---------------------------------------------------------------------------
// Actora Gateway — 自动续订 cron + 失败护栏 + daemon（ERC-4337）
// ---------------------------------------------------------------------------
// 服务端定时续订引擎：扫描 enabled 登记，在订阅到期窗口内用 session key 签发
// UserOp 自动续订（智能账户自付 gas）。轨道只有一条（2026-10-22 起）：
//   · chain —— 调用 SubscriptionManager.subscribe(planId)，锚点 chain_subscriptions。
// 旧的 x402 escrow 充值轨道已下线（不预充值，按次与订阅均由 session key 直接支付）。
//
// 本模块只承载"续订调度"：
//   resolveCurrentSubscription 双归属订阅解析 + 指针前移
//   watchFunding               e4 余额不足提前告警（资金巡检）
//   renewOne / runAutoRenewScan 单行续订 + 全量扫描（含失败护栏暂停）
//   start/stopAutoRenewDaemon  daemon 生命周期
// 会话创建 / 确认 / 撤销在 aa-session；账户部署 / 资金读取在 aa-account。
// ---------------------------------------------------------------------------

import { encodeFunctionData, parseAbi, type Address, type Hex } from 'viem'
import { getPool } from '../lib/db'
import { accountLockKey, withAccountLock } from '../lib/account-lock'
import { config } from '../config'
import { decryptApiKey } from '../lib/crypto'
import { sendAlert } from '../lib/alert'
import { checkFundingSufficiency } from '../lib/aa-funding'
import {
  AA_GAS,
  SUBSCRIBE_SELECTOR,
  isAutoRenewEnabled,
  relayServiceFeeWeiFor,
  submitUserOp,
  subscriptionManagerFor,
  type AaChain,
} from '../lib/aa-relay'
import {
  buildAgentSessionOp,
  estimateKeelFees,
  keelTokenPaymasterFor,
  normalizeSessionPolicy,
  type KeelSessionPolicy,
} from '../lib/aa-keel'
import { isTokenPlan, resolveAutoRenewChain } from './aa-session'
import { getAccountFunding } from './aa-account'
import { recordSubscriptionSettlement } from './reputation-subscription'
import { log } from './chain-data-reader'

/** 续订调用 calldata 编码 ABI */
const SUBSCRIBE_ABI = parseAbi(['function subscribe(uint256 planId) payable'])

/**
 * 链下策略预检（v1）：target/selector/value 白名单 + 有效期。
 * 链上 KeelPolicyHook 仍是最终硬约束；此处只把「配置错误」提前成 fatal，
 * 避免每轮扫描都白跑一笔注定失败的上链。
 */
function policyAllows(
  policy: KeelSessionPolicy,
  call: { target: Address; selector: Hex; value: bigint },
  nowSec: number,
): { ok: boolean; reason?: string } {
  const now = BigInt(nowSec)
  if (policy.validAfter > 0n && now < policy.validAfter) return { ok: false, reason: 'session not yet valid' }
  if (policy.validUntil > 0n && now > policy.validUntil) return { ok: false, reason: 'session expired' }
  const rule = policy.permissions.find((p) =>
    p.targets.some((t) => t.toLowerCase() === call.target.toLowerCase()),
  )
  if (!rule) return { ok: false, reason: `target ${call.target} not in session policy` }
  if (rule.selectors?.length && !rule.selectors.some((s) => s.toLowerCase() === call.selector.toLowerCase())) {
    return { ok: false, reason: `selector ${call.selector} not allowed for ${call.target}` }
  }
  // SDK 约定 valueLimit 0n = 不限
  if (rule.valueLimit !== undefined && rule.valueLimit > 0n && call.value > rule.valueLimit) {
    return { ok: false, reason: `value ${call.value} exceeds per-tx limit ${rule.valueLimit}` }
  }
  return { ok: true }
}

/**
 * 登记行所在链（迁移 038 起 `aa_auto_renew.chain` NOT NULL DEFAULT 'bsc'）。
 * 用 resolveAutoRenewChain 而非直接取值：未部署 AA 栈的链会让它抛 422 —— 扫描层
 * 捕获后按 fatal 暂停（绝不回退其他链，否则会在错误的链上扣费）。
 */
function rowChain(row: any): AaChain {
  return resolveAutoRenewChain(row?.chain)
}

/** 续订提交冷却（ms）：防止收据确认前 / indexer 指针前移前对同一期重复提交 */
const RENEW_COOLDOWN_MS = 10 * 60_000

// 进程内扫描防重（pm2 fork 单进程；跨进程由 DB last_renew_at 冷却兜底）
const inFlight = new Set<string>()

/** daemon 健康指标（health 端点暴露，供监控告警） */
export const autoRenewStats = {
  lastScanAt: null as string | null,
  lastScan: { checked: 0, renewed: 0, failed: 0, alerts: 0 },
  pausedCount: 0,
  awaitingGasCount: 0,
}

export function getAutoRenewStats(): typeof autoRenewStats {
  return { ...autoRenewStats, lastScan: { ...autoRenewStats.lastScan } }
}

/**
 * 当前应续订的订阅（导出供单测；续订 cron 与自愈共用）。
 * 自动续订的链上归属是智能账户（ERC-4337 的 msg.sender），indexer 按 msg.sender
 * 写入 chain_subscriptions，因此查询必须同时覆盖 EOA 与 account_address 两个归属。
 *   - 指针优先：current_subscription_id 指向的订阅 active 且无更新订阅时直接使用；
 *     若续订后 indexer 已产生账户名下的新订阅 → 前移指针返回新订阅（防对旧订阅
 *     重复续订扣费）；
 *   - 回退：EOA 或智能账户名下的最新一条 active/过期订阅（pointerMoved 供自愈前移）。
 *
 * `_rail` 仅为兼容旧调用方保留（x402 轨道已于 2026-10-22 下线，恒按链上轨道解析）。
 */
export async function resolveCurrentSubscription(
  subscriber: string,
  agentId: number,
  accountAddress: string,
  currentSubscriptionId?: number | null,
  _rail: string = 'chain',
  chain: AaChain = 'bsc',
): Promise<{ subscription: any; pointerMoved?: number } | null> {
  const pool = getPool()
  const subjects = [subscriber.toLowerCase(), accountAddress.toLowerCase()]
  // ① 指针优先：指针指向的订阅仍 active → 若无更新订阅则直接使用
  //    **按链限定**：subscription_id 只在链内唯一（035 后 PK 含 chain），
  //    不带链会把别的链的同号订阅当成自己的 → 错价续订。
  if (currentSubscriptionId) {
    const { rows } = await pool.query(
      `SELECT subscription_id, status, started_at, expires_at, amount_wei
       FROM chain_subscriptions WHERE subscription_id = $1 AND chain = $2`,
      [currentSubscriptionId, chain],
    )
    if (rows[0] && Number(rows[0].status) === 1) {
      const newer = await pool.query(
        `SELECT subscription_id, status, started_at, expires_at, amount_wei
         FROM chain_subscriptions
         WHERE LOWER(subscriber) IN ($1, $2) AND agent_id = $3 AND chain = $4
           AND subscription_id > $5 AND status IN (1,2)
         ORDER BY subscription_id DESC LIMIT 1`,
        [...subjects, agentId, chain, currentSubscriptionId],
      )
      if (newer.rows[0]) {
        // 已有更新的订阅（自动续订产生，归属智能账户）→ 前移指针
        return { subscription: newer.rows[0], pointerMoved: Number(newer.rows[0].subscription_id) }
      }
      return { subscription: rows[0] }
    }
  }
  // ② 回退：EOA 或智能账户名下的最新一条 active/过期订阅
  const { rows } = await pool.query(
    `SELECT subscription_id, status, started_at, expires_at, amount_wei
     FROM chain_subscriptions
     WHERE LOWER(subscriber) IN ($1, $2) AND agent_id = $3 AND chain = $4 AND status IN (1,2)
     ORDER BY subscription_id DESC LIMIT 1`,
    [...subjects, agentId, chain],
  )
  const sub = rows[0] ?? null
  if (!sub) return null
  const pointerMoved = Number(sub.subscription_id) !== Number(currentSubscriptionId ?? 0) ? Number(sub.subscription_id) : undefined
  return { subscription: sub, pointerMoved }
}

/** 暂停续订（失败护栏）：扫描只处理 enabled 行，暂停后不再骚扰重试；用户充值后 resume。
 *  chain 此处只是**登记行定位键**（PK 含 chain），故类型为 string —— 未部署 AA 栈的链
 *  也要能精确暂停自己的那一行，不能因能力门禁而漏停。 */
async function pauseAutoRenew(
  subscriber: string,
  agentId: number,
  planId: number,
  chain: string,
  reason: string,
): Promise<void> {
  await getPool().query(
    `UPDATE aa_auto_renew SET renew_status = 'paused', paused_reason = $1, paused_at = NOW(), updated_at = NOW()
     WHERE subscriber = $2 AND agent_id = $3 AND plan_id = $4 AND chain = $5`,
    [reason, subscriber.toLowerCase(), agentId, planId, chain],
  )
  autoRenewStats.pausedCount++
  await sendAlert(`auto-renew paused (${subscriber}:${agentId}:${planId}:${chain})`, { reason })
  log.warn(`[aa-renewal] paused ${subscriber}:${agentId}:${planId}:${chain} → ${reason}`)
}

/**
 * 记录续订失败并计数。
 *  - fatal=false（默认，资金不足/链上失败/临时异常）：递增 renew_fail_count，
 *    超过 AA_RENEW_MAX_FAIL_COUNT 自动暂停 + 告警（避免每轮无限重试）；
 *  - fatal=true（订阅消失/计划失效/策略拒绝等不可自愈）：直接暂停 + 告警。
 */
async function markRenewError(
  subscriber: string,
  agentId: number,
  planId: number,
  chain: string,
  err: string,
  opts: { fatal?: boolean } = {},
): Promise<void> {
  const pool = getPool()
  if (opts.fatal) {
    await pauseAutoRenew(subscriber, agentId, planId, chain, err)
    return
  }
  const { rows } = await pool.query(
    `UPDATE aa_auto_renew SET last_renew_err = $1, last_renew_at = NULL,
       renew_fail_count = renew_fail_count + 1, updated_at = NOW()
     WHERE subscriber = $2 AND agent_id = $3 AND plan_id = $4 AND chain = $5
     RETURNING renew_fail_count, renew_status`,
    [err, subscriber.toLowerCase(), agentId, planId, chain],
  )
  log.warn(`[aa-renewal] ${subscriber}:${agentId}:${planId}:${chain} → ${err}`)
  const row = rows[0]
  if (row && row.renew_status !== 'paused' && Number(row.renew_fail_count) >= config.aaRenewMaxFailCount) {
    await pauseAutoRenew(subscriber, agentId, planId, chain, `连续失败 ${row.renew_fail_count} 次：${err}`)
  }
}

/**
 * 挂起为 awaiting_gas：链上资金（escrow / EntryPoint deposit / native）不足。
 *  - 不计入 renew_fail_count、不触发暂停护栏（充值即自愈）；
 *  - 扫描仍会复查该行（renew_status IN ('enabled','awaiting_gas')），到位后自动续订；
 *  - 可由用户 resume 手动恢复。
 */
async function markAwaitingGas(
  subscriber: string,
  agentId: number,
  planId: number,
  chain: string,
  reason: string,
): Promise<void> {
  await getPool().query(
    `UPDATE aa_auto_renew SET renew_status = 'awaiting_gas', last_renew_err = $1,
       last_renew_at = NULL, updated_at = NOW()
     WHERE subscriber = $2 AND agent_id = $3 AND plan_id = $4 AND chain = $5`,
    [reason, subscriber.toLowerCase(), agentId, planId, chain],
  )
  autoRenewStats.awaitingGasCount++
  log.warn(`[aa-renewal] awaiting_gas ${subscriber}:${agentId}:${planId}:${chain} → ${reason}`)
}

/** resume：用户充值后恢复被挂起（awaiting_gas）或暂停的自动续订（重置失败计数） */
export async function resumeAutoRenew(p: {
  subscriber: string
  agentId: number
  planId: number
  /** 订阅所在的链（缺省 'bsc'） */
  chain?: string
}): Promise<void> {
  const chain = resolveAutoRenewChain(p.chain)
  const pool = getPool()
  const { rows } = await pool.query(
    `UPDATE aa_auto_renew SET renew_status = 'enabled', paused_reason = NULL, paused_at = NULL,
       renew_fail_count = 0, last_renew_err = NULL, updated_at = NOW()
     WHERE subscriber = $1 AND agent_id = $2 AND plan_id = $3 AND chain = $4
       AND renew_status IN ('paused', 'awaiting_gas')
     RETURNING plan_id`,
    [p.subscriber.toLowerCase(), p.agentId, p.planId, chain],
  )
  if (!rows[0]) {
    const err = new Error('no paused or awaiting_gas auto-renew to resume (call enable first)') as Error & {
      status?: number
    }
    err.status = 404
    throw err
  }
  log.info(`[aa-renewal] resumed: chain=${chain} sub=${p.subscriber} plan=${p.planId}`)
}

/**
 * 资金巡检（e4，余额不足主动告警）：在续订窗口开启前（到期前 AA_ALERT_AHEAD_SEC 秒）
 * 检查智能账户三类资金，任一不足则向 webhook 提前告警（不等续订失败才报）。
 *   - 已进入续订窗口（到期前 windowSec 内）→ 跳过，交给 renewOne ⑦ 的资金预检处理；
 *   - 告警节流：同登记距上次告警 < AA_ALERT_MIN_INTERVAL_SEC → 跳过（防每轮扫描轰炸）。
 * 判定口径与 renewOne ⑦ 共用 checkFundingSufficiency（lib/aa-funding），但阈值不同：
 *   e4 提前告警更严格（escrow ≥ 2×固定费留充值缓冲、native ≥ 订阅价），
 *   renewOne ⑦ 是续订时实际硬门槛（escrow ≥ 1×固定费、仅要求 gas 非零）。
 * 返回 null=未进入窗口；否则 { alerted, shortages }。
 */
export async function watchFunding(
  row: any,
  nowSec: number,
  chain: AaChain,
): Promise<{ alerted: boolean; shortages: string[] } | null> {
  const pool = getPool()
  const { subscriber, agent_id: agentId, plan_id: planId } = row
  const resolved = await resolveCurrentSubscription(
    subscriber,
    agentId,
    row.account_address,
    row.current_subscription_id,
    'chain',
    chain,
  )
  if (!resolved) return null
  const expiresAt = Number(resolved.subscription.expires_at ?? 0)
  // ① 未进入提前告警窗口 → 不巡检
  if (expiresAt <= 0 || nowSec < expiresAt - config.aaAlertAheadSec) return null
  // ② 已进入续订窗口 → 交给 renewOne 的资金预检（此处跳过，避免与失败护栏重复）
  if (expiresAt <= nowSec + config.aaAutoRenewWindowSec) return null
  // ③ 资金检查（统一判定，escrow 留 2× 余量 + 要求 native ≥ 订阅价）
  const funding = await getAccountFunding(row.account_address, chain)
  const priceWei = BigInt(resolved.subscription.amount_wei ?? 0)
  const shortages = checkFundingSufficiency(
    funding,
    priceWei,
    relayServiceFeeWeiFor(chain),
    { escrowMargin: 2n, requirePrice: true },
  )
  if (shortages.length === 0) return { alerted: false, shortages }
  // ④ 告警节流：距上次告警 < 最小间隔 → 跳过
  const { rows } = await pool.query(
    `SELECT last_funding_alert_at FROM aa_auto_renew
     WHERE subscriber = $1 AND agent_id = $2 AND plan_id = $3 AND chain = $4`,
    [subscriber.toLowerCase(), agentId, planId, chain],
  )
  const lastAt = rows[0]?.last_funding_alert_at
  if (lastAt && Date.now() - new Date(lastAt).getTime() < config.aaAlertMinIntervalSec * 1000) {
    return { alerted: false, shortages }
  }
  // ⑤ 发送告警 + 记录告警时间
  await sendAlert(`auto-renew funding low (${subscriber}:${agentId}:${planId}:${chain})`, {
    reason: shortages.join('; '),
    account: row.account_address,
    subscriptionId: Number(resolved.subscription.subscription_id),
    expiresAt,
    funding: {
      nativeWei: funding.nativeWei.toString(),
      epDepositWei: funding.epDepositWei.toString(),
      escrowWei: funding.escrowWei.toString(),
    },
  })
  await pool.query(
    `UPDATE aa_auto_renew SET last_funding_alert_at = NOW(), updated_at = NOW()
     WHERE subscriber = $1 AND agent_id = $2 AND plan_id = $3 AND chain = $4`,
    [subscriber.toLowerCase(), agentId, planId, chain],
  )
  log.warn(`[aa-renewal] funding alert sent: ${subscriber}:${agentId}:${planId}:${chain} → ${shortages.join('; ')}`)
  return { alerted: true, shortages }
}

/** 单行续订处理。返回 true=已续订，false=尝试但失败，null=未到期/不应续订。
 *  chain = 该登记行所在链（由扫描层用 resolveAutoRenewChain 校验后传入），
 *  链上地址 / RPC / gas 全部按它解析 —— 绝不隐含 内部测试链。 */
async function renewOne(row: any, nowSec: number, windowSec: number, chain: AaChain): Promise<boolean | null> {
  const pool = getPool()
  const { subscriber, agent_id: agentId, plan_id: planId } = row

  // ⓪ 会话模块代际：v0（Kernel v3 session module + permissionsHash）已随 Keel SDK v1
  //    下线，链上签名布局不兼容且无迁移工具 —— 只能让用户重新授权一次（fatal 暂停）。
  if (String(row.module_version ?? 'v0') !== 'v1') {
    await markRenewError(
      subscriber,
      agentId,
      planId,
      chain,
      'session was authorized with the legacy (v0) module — call enable again to re-authorize on v1',
      { fatal: true },
    )
    return null
  }

  // ① 当前应续订的订阅（指针为锚；覆盖 EOA 与智能账户两个归属，按链限定）
  const resolved = await resolveCurrentSubscription(
    subscriber,
    agentId,
    row.account_address,
    row.current_subscription_id,
    'chain',
    chain,
  )
  if (!resolved) {
    // 订阅不存在：重试无意义（fatal 直接暂停）
    await markRenewError(subscriber, agentId, planId, chain, 'no active subscription to renew', { fatal: true })
    return null
  }
  const cur = resolved.subscription

  // ② 指针自愈（续订成功后 indexer 产生新订阅，这里前移）
  if (resolved.pointerMoved) {
    await pool.query(
      `UPDATE aa_auto_renew SET current_subscription_id = $1, updated_at = NOW()
       WHERE subscriber = $2 AND agent_id = $3 AND plan_id = $4 AND chain = $5`,
      [resolved.pointerMoved, subscriber.toLowerCase(), agentId, planId, chain],
    )
    row.current_subscription_id = resolved.pointerMoved
  }

  // ③ 到期窗口：到期前 windowSec 内或过期不超过 windowSec 才续订
  const expiresAt = Number(cur.expires_at ?? 0)
  if (expiresAt > nowSec + windowSec) return null // 未到窗口
  if (nowSec - expiresAt > windowSec) {
    // 错过续订窗口：重试无意义（fatal 直接暂停）
    await markRenewError(subscriber, agentId, planId, chain, `subscription expired too long ago (${nowSec - expiresAt}s)`, { fatal: true })
    return null
  }

  // ④ 冷却期防重：刚提交过（收据确认前 / 指针前移前）不重复提交
  if (row.last_renew_at && Date.now() - new Date(row.last_renew_at).getTime() < RENEW_COOLDOWN_MS) return null

  // ⑤ 计划仍有效。**按链限定**：plan_id 只在链内唯一，不带链会取到别的链的价格。
  const planRes = await pool.query(
    `SELECT price, active, pay_token FROM subscription_plans WHERE plan_id = $1 AND chain = $2`,
    [planId, chain],
  )
  if (!planRes.rows[0] || !planRes.rows[0].active) {
    // 计划下架：重试无意义（fatal 直接暂停）
    await markRenewError(subscriber, agentId, planId, chain, 'plan is inactive — renewal stopped', { fatal: true })
    return null
  }
  const priceWei = String(planRes.rows[0].price)
  // 轨 A（ERC-20 计价，pay_token 非零）：合约对 ERC-20 计划强制 msg.value == 0 并走
  // `safeTransferFrom` pull（SubscriptionManager L229/L265）⇒ 续订的 execute value 必须为
  // 0（只有 enable 时那次一次性 approve 授过信）。原生币计划仍带 price。
  const tokenPlan = isTokenPlan(planRes.rows[0].pay_token)
  const callValue = tokenPlan ? 0n : BigInt(priceWei)

  // ⑥ 链下策略预检（target/selector/valueLimit/有效期）—— 目标按链解析，
  //    必须与 createAutoRenew 写入 session 策略时的 target/selector 完全一致。
  const renewTarget: Address = subscriptionManagerFor(chain)
  const policy = normalizeSessionPolicy(row.policy_json)
  const call = {
    target: renewTarget,
    selector: SUBSCRIBE_SELECTOR,
    value: callValue,
  }
  const v = policyAllows(policy, call, nowSec)
  if (!v.ok) {
    // 策略拒绝（白名单/限额/有效期）：配置问题，重试无意义（fatal 直接暂停）
    await markRenewError(subscriber, agentId, planId, chain, `policy denied: ${v.reason}`, { fatal: true })
    return null
  }

  // ⑦ 资金预检：
  //    - escrow 余额 → 仅 legacy 通道的 relay 服务费（预扣固定费+预估 gas）；
  //      v1 默认 standard 直连 bundler，不经 relay，故不再要求 escrow；
  //    - EntryPoint deposit / native → UserOp gas；
  //    - native 余额 → execute value（订阅费）。
  // token paymaster 开启时 gas 由 paymaster 垫付（稳定币结算），不再要求自备 gas。
  const paymaster = config.aaTokenPaymaster
    ? keelTokenPaymasterFor(chain, config.aaTokenPaymasterToken)
    : undefined
  const needsEscrow = config.aaBundlerMode === 'legacy'
  const funding = await getAccountFunding(row.account_address, chain)
  const fundingShortages = checkFundingSufficiency(
    funding,
    callValue, // token 计划不消耗原生币（ERC-20 由合约 pull），故为 0n
    needsEscrow ? relayServiceFeeWeiFor(chain) : 0n,
    {
      escrowMargin: 1n,
      requirePrice: false,
      ...(paymaster ? { requireGas: false } : {}),
    },
  )
  if (fundingShortages.length > 0) {
    // 资金不足属可自愈状态：挂起 awaiting_gas，不计数失败、不暂停
    await markAwaitingGas(subscriber, agentId, planId, chain, fundingShortages.join('; '))
    return null
  }

  // ⑧ 构造 + 签名 + 上链（先打时间戳防重，失败清空允许重试）
  //    与按次支付共用账户锁：同一智能账户的 UserOp 必须串行到收据确认，
  //    否则并发签发会读到同一个 EntryPoint nonce（后一笔被 bundler 拒绝）。
  const result = await withAccountLock(accountLockKey(subscriber, chain), async () => {
    const sessionKey = decryptApiKey(row.session_key_enc, config.masterEncryptionKey)
    const data = encodeFunctionData({ abi: SUBSCRIBE_ABI, functionName: 'subscribe', args: [BigInt(planId)] })
    const op = await buildAgentSessionOp({
      chain,
      account: row.account_address as Address,
      // policy 必须与 enable 时逐字节一致，否则链上 commitment 失配（AA24）。
      policy,
      slot: Number(row.slot ?? 0),
      call: { target: renewTarget, value: callValue, data },
      sessionPrivateKey: sessionKey as Hex,
      gas: { ...AA_GAS, ...(await estimateKeelFees(chain)) },
      ...(paymaster ? { paymaster } : {}),
    })
    await pool.query(
      `UPDATE aa_auto_renew SET last_renew_at = NOW(), updated_at = NOW()
       WHERE subscriber = $1 AND agent_id = $2 AND plan_id = $3 AND chain = $4`,
      [subscriber.toLowerCase(), agentId, planId, chain],
    )
    // 异步提交（wait:false → 202 + userOpHash）后轮询收据，解耦长连接（infraX REQ-3 口径）
    return submitUserOp(op, { pollMs: 150_000, chain })
  })
  const success = result.status === 'confirmed' && Boolean(result.receipt?.success)
  if (success) {
    const txHash = (result.receipt?.txHash ?? null) as string | null
    await pool.query(
      `UPDATE aa_auto_renew SET renew_count = renew_count + 1, last_renew_tx = $2, last_renew_err = NULL,
         renew_fail_count = 0,
         renew_log = renew_log || $4::jsonb, updated_at = NOW()
       WHERE subscriber = $1 AND agent_id = $3 AND plan_id = $5 AND chain = $6`,
      [
        subscriber.toLowerCase(),
        result.userOpHash,
        agentId,
        JSON.stringify([
          {
            at: new Date().toISOString(),
            rail: 'chain',
            chain,
            subscriptionId: Number(cur.subscription_id),
            planId,
            userOpHash: result.userOpHash,
            txHash,
          },
        ]),
        planId,
        chain,
      ],
    )
    log.info(`[aa-renewal] renewed (chain) chain=${chain} plan ${planId} for ${subscriber} (op=${result.userOpHash})`)

    // ⑨ 信誉闭环：本次续订已产生新的链上订阅（subscriber = 智能账户），
    //    把订阅状态作为结算证据写入 PaymentReputationOracleV2（免签名、第三方可核验）。
    //    异步执行，失败只记日志 —— 绝不影响续订结果。
    void recordSubscriptionSettlement({
      chain,
      agentId,
      subscriber: String(row.account_address),
    })
      .then((r) => {
        if (!r.ok) {
          log.warn(`[aa-renewal] reputation record skipped (${chain}#${agentId}): ${r.status}${r.reason ? ` (${r.reason})` : ''}`)
        }
      })
      .catch((err) => log.warn(`[aa-renewal] reputation record failed (${chain}#${agentId}): ${(err as Error).message}`))
    return true
  }
  if (result.status === 'reverted') {
    await markRenewError(subscriber, agentId, planId, chain, `renewal op reverted on-chain (op=${result.userOpHash})`)
  } else {
    // pending 超时：预扣保留、非致命；冷却期内不再重提，由下次 scan 复查（op 可能已确认）
    await markRenewError(subscriber, agentId, planId, chain, `renewal op pending at timeout (op=${result.userOpHash})`)
  }
  return false
}

/** 全量扫描：先做资金巡检（e4 提前告警），再对每个 enabled / awaiting_gas 登记做到期续订 */
export async function runAutoRenewScan(): Promise<{ checked: number; renewed: number; failed: number; alerts: number }> {
  if (!isAutoRenewEnabled()) return { checked: 0, renewed: 0, failed: 0, alerts: 0 }
  const { rows } = await getPool().query(
    `SELECT subscriber, agent_id, plan_id, chain, account_address, session_id, session_key_enc, policy_json,
            slot, module_version, rail, current_subscription_id, last_renew_at
     FROM aa_auto_renew WHERE renew_status IN ('enabled', 'awaiting_gas')`,
  )
  const nowSec = Math.floor(Date.now() / 1000)
  const windowSec = config.aaAutoRenewWindowSec
  let renewed = 0
  let failed = 0
  let alerts = 0
  for (const row of rows) {
    // 进程内防重键含 chain（登记唯一性是 (subscriber, agent_id, plan_id, chain)）
    const key = `${row.subscriber}:${row.agent_id}:${row.plan_id}:${row.chain}`
    if (inFlight.has(key)) continue
    inFlight.add(key)
    try {
      // x402 escrow 充值轨道已于 2026-10-22 下线：历史登记直接暂停，等用户按链上轨道重开。
      if (String(row.rail ?? 'chain') === 'x402') {
        failed++
        await markRenewError(
          row.subscriber,
          row.agent_id,
          row.plan_id,
          String(row.chain),
          'x402 auto-renew rail has been discontinued — re-enable auto-renew on the chain rail',
          { fatal: true },
        )
        continue
      }
      // 能力门禁：未部署 AA 栈的链 → 直接 fatal 暂停等人工处理（绝不回退 内部测试链，
      // 否则会在别的链上按别的价格扣费）。
      let chain: AaChain
      try {
        chain = rowChain(row)
      } catch (chainErr: any) {
        failed++
        await markRenewError(
          row.subscriber,
          row.agent_id,
          row.plan_id,
          String(row.chain),
          `renewal unavailable on this chain: ${chainErr.message}`,
          { fatal: true },
        )
        continue
      }
      const chainKey = `${key}:${chain}`
      // e4 资金巡检（提前告警；失败不阻塞续订主流程）
      try {
        const w = await watchFunding(row, nowSec, chain)
        if (w?.alerted) alerts++
      } catch (wErr: any) {
        log.warn(`[aa-renewal] funding watch failed for ${chainKey}: ${wErr.message}`)
      }
      const r = await renewOne(row, nowSec, windowSec, chain)
      if (r === true) renewed++
      else if (r === false) failed++
    } catch (err: any) {
      failed++
      await markRenewError(row.subscriber, row.agent_id, row.plan_id, String(row.chain), `scan error: ${err.message}`)
    } finally {
      inFlight.delete(key)
    }
  }
  if (rows.length > 0) {
    log.info(`[aa-renewal] scan done: ${rows.length} checked, ${renewed} renewed, ${failed} failed, ${alerts} funding alerts`)
  }
  autoRenewStats.lastScanAt = new Date().toISOString()
  autoRenewStats.lastScan = { checked: rows.length, renewed, failed, alerts }
  return { checked: rows.length, renewed, failed, alerts }
}

let timer: NodeJS.Timeout | null = null

export function startAutoRenewDaemon(): void {
  if (!isAutoRenewEnabled()) {
    log.warn('[aa-renewal] daemon disabled (AA_AUTO_RENEW_ENABLED / AA_RELAY_URL / AA_RELAY_API_KEY not set)')
    return
  }
  if (timer) return
  const run = (): void => {
    runAutoRenewScan().catch((err) => log.error(`[aa-renewal] scan error: ${err.message}`))
  }
  run()
  timer = setInterval(run, config.aaAutoRenewIntervalSec * 1000)
  log.info(`[aa-renewal] daemon started (every ${config.aaAutoRenewIntervalSec}s, window ${config.aaAutoRenewWindowSec}s)`)
}

export function stopAutoRenewDaemon(): void {
  if (timer) {
    clearInterval(timer)
    timer = null
  }
}
