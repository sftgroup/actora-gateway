// ---------------------------------------------------------------------------
// Actora Gateway — 自动续订 cron + 失败护栏 + daemon（ERC-4337）
// ---------------------------------------------------------------------------
// 服务端定时续订引擎：扫描 enabled 登记，在订阅到期窗口内用 session key 签发
// UserOp 自动续订（智能账户自付 gas）。两条轨道（rail，见 migration 037）：
//   · chain —— 调用 SubscriptionManager.subscribe(planId)，锚点 chain_subscriptions；
//   · x402  —— 调用 InfraXEscrow.deposit()（充值一期价格），确认后经 x402 兜底入账
//     （escrow `Deposited` 事件）+ subscribeX402 续期 fiat_subscriptions，锚点为
//     current_fiat_subscription_id（每期产生新行 → 指针前移）。
//
// 本模块只承载"续订调度"：
//   resolveCurrentSubscription 双归属订阅解析 + 指针前移（两条轨道各自解析）
//   watchFunding               e4 余额不足提前告警（资金巡检）
//   renewOne / runAutoRenewScan 单行续订 + 全量扫描（含失败护栏暂停）
//   start/stopAutoRenewDaemon  daemon 生命周期
// 会话创建 / 确认 / 撤销在 aa-session；账户部署 / 资金读取在 aa-account。
// ---------------------------------------------------------------------------

import { encodeFunctionData, parseAbi, type Address } from 'viem'
import { getPool } from '../lib/db'
import { config } from '../config'
import { decryptApiKey } from '../lib/crypto'
import { sendAlert } from '../lib/alert'
import { checkFundingSufficiency } from '../lib/aa-funding'
import {
  AA_GAS,
  ESCROW_DEPOSIT_SELECTOR,
  SUBSCRIBE_SELECTOR,
  aaPublicClient,
  estimateFees,
  escrowFor,
  getAaChainConfig,
  isAutoRenewEnabled,
  loadAaSdk,
  parsePolicy,
  relayServiceFeeWeiFor,
  submitUserOp,
  subscriptionManagerFor,
  type AaChain,
} from '../lib/aa-relay'
import { isTokenPlan, resolveAutoRenewChain, type AutoRenewRail } from './aa-session'
import { getAccountFunding } from './aa-account'
import { paymentsBridge } from './payments-bridge'
import { verifyAndCredit } from './x402'
import { x402ChainKey } from './chain-config'
import { log } from './chain-data-reader'

/** 续订调用 calldata 编码 ABI（按轨道二选一，见 renewOne ⑧） */
const SUBSCRIBE_ABI = parseAbi(['function subscribe(uint256 planId) payable'])
const ESCROW_DEPOSIT_ABI = parseAbi(['function deposit() payable'])

/** 登记的续订轨道（缺省/未知值一律按链上轨道处理，与 migration 037 默认值一致） */
function rowRail(row: any): AutoRenewRail {
  return row?.rail === 'x402' ? 'x402' : 'chain'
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
 * x402 轨道的续订锚点解析（与链上轨道语义对称）。
 * 锚点 = fiat_subscriptions.id（provider='x402'）；该表没有金额列，价格取
 * subscription_plans.price。归属同样覆盖 EOA 与派生智能账户（App 内付款方是智能账户）。
 * 指针前移：x402 续订会**新增一行**（provider_sub_id = 新 txHash，ON CONFLICT 不命中），
 * 故账户名下出现更新的 active 行时必须前移指针，否则会对旧期重复充值。
 */
async function resolveCurrentFiatSubscription(
  subscriber: string,
  agentId: number,
  accountAddress: string,
  currentSubscriptionId?: number | null,
): Promise<{ subscription: any; pointerMoved?: number } | null> {
  const pool = getPool()
  const subjects = [subscriber.toLowerCase(), accountAddress.toLowerCase()]
  // 时间列归一为 unix 秒（fiat_subscriptions 为 TIMESTAMPTZ，chain_subscriptions 为 BIGINT，
  // 下游 renewOne/watchFunding 统一按秒比较 —— 不归一会被当成毫秒）
  const base = `SELECT fs.id AS subscription_id, fs.status,
                       EXTRACT(EPOCH FROM fs.starts_at)::bigint AS started_at,
                       EXTRACT(EPOCH FROM fs.expires_at)::bigint AS expires_at,
                       fs.period, fs.plan_id, fs.agent_id, sp.price AS amount_wei
                FROM fiat_subscriptions fs
                LEFT JOIN subscription_plans sp ON sp.plan_id = fs.plan_id`
  // ① 指针优先：指针指向的订阅仍 active → 若无更新订阅则直接使用
  if (currentSubscriptionId) {
    const { rows } = await pool.query(
      `${base} WHERE fs.id = $1 AND fs.provider = 'x402'`,
      [currentSubscriptionId],
    )
    if (rows[0] && String(rows[0].status) === 'active') {
      const newer = await pool.query(
        `${base} WHERE LOWER(fs.subscriber) IN ($1, $2) AND fs.agent_id = $3
           AND fs.provider = 'x402' AND fs.id > $4 AND fs.status = 'active'
         ORDER BY fs.id DESC LIMIT 1`,
        [...subjects, agentId, currentSubscriptionId],
      )
      if (newer.rows[0]) {
        return { subscription: newer.rows[0], pointerMoved: Number(newer.rows[0].subscription_id) }
      }
      return { subscription: rows[0] }
    }
  }
  // ② 回退：EOA 或智能账户名下最新一条 active 订阅
  const { rows } = await pool.query(
    `${base} WHERE LOWER(fs.subscriber) IN ($1, $2) AND fs.agent_id = $3
       AND fs.provider = 'x402' AND fs.status = 'active'
     ORDER BY fs.id DESC LIMIT 1`,
    [...subjects, agentId],
  )
  const sub = rows[0] ?? null
  if (!sub) return null
  const pointerMoved =
    Number(sub.subscription_id) !== Number(currentSubscriptionId ?? 0) ? Number(sub.subscription_id) : undefined
  return { subscription: sub, pointerMoved }
}

/**
 * 当前应续订的订阅（导出供单测；续订 cron 与自愈共用）。
 * rail='chain'：自动续订的链上归属是智能账户（ERC-4337 的 msg.sender），indexer 按
 * msg.sender 写入 chain_subscriptions，因此查询必须同时覆盖 EOA 与 account_address
 * 两个归属。
 *   - 指针优先：current_subscription_id 指向的订阅 active 且无更新订阅时直接使用；
 *     若续订后 indexer 已产生账户名下的新订阅 → 前移指针返回新订阅（防对旧订阅
 *     重复续订扣费）；
 *   - 回退：EOA 或智能账户名下的最新一条 active/过期订阅（pointerMoved 供自愈前移）。
 * rail='x402'：记账在 fiat_subscriptions（见 resolveCurrentFiatSubscription）。
 */
export async function resolveCurrentSubscription(
  subscriber: string,
  agentId: number,
  accountAddress: string,
  currentSubscriptionId?: number | null,
  rail: AutoRenewRail = 'chain',
  chain: AaChain = 'bsc',
): Promise<{ subscription: any; pointerMoved?: number } | null> {
  if (rail === 'x402') {
    return resolveCurrentFiatSubscription(subscriber, agentId, accountAddress, currentSubscriptionId)
  }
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
  const rail = rowRail(row)
  const resolved = await resolveCurrentSubscription(
    subscriber,
    agentId,
    row.account_address,
    row.current_subscription_id,
    rail,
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
  const rail = rowRail(row)

  // ① 当前应续订的订阅（指针为锚；覆盖 EOA 与智能账户两个归属，按链限定）
  const resolved = await resolveCurrentSubscription(
    subscriber,
    agentId,
    row.account_address,
    row.current_subscription_id,
    rail,
    chain,
  )
  if (!resolved) {
    // 订阅不存在：重试无意义（fatal 直接暂停）
    await markRenewError(subscriber, agentId, planId, chain, 'no active subscription to renew', { fatal: true })
    return null
  }
  const cur = resolved.subscription

  // ② 指针自愈（续订成功后 indexer 产生新订阅 / x402 产生新记账行，这里前移）
  if (resolved.pointerMoved) {
    const pointerCol = rail === 'x402' ? 'current_fiat_subscription_id' : 'current_subscription_id'
    await pool.query(
      `UPDATE aa_auto_renew SET ${pointerCol} = $1, updated_at = NOW()
       WHERE subscriber = $2 AND agent_id = $3 AND plan_id = $4 AND chain = $5`,
      [resolved.pointerMoved, subscriber.toLowerCase(), agentId, planId, chain],
    )
    row[pointerCol] = resolved.pointerMoved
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

  // ⑤ 计划仍有效（x402 轨道还需 period 用于链下续期记账）。**按链限定**：
  //    plan_id 只在链内唯一，不带链会取到别的链的价格（实测差 10 倍）。
  const planRes = await pool.query(
    `SELECT price, period, active, pay_token FROM subscription_plans WHERE plan_id = $1 AND chain = $2`,
    [planId, chain],
  )
  if (!planRes.rows[0] || !planRes.rows[0].active) {
    // 计划下架：重试无意义（fatal 直接暂停）
    await markRenewError(subscriber, agentId, planId, chain, 'plan is inactive — renewal stopped', { fatal: true })
    return null
  }
  const priceWei = String(planRes.rows[0].price)
  const planPeriod = String(planRes.rows[0].period ?? 'month')
  // 轨 A（ERC-20 计价，pay_token 非零）：合约对 ERC-20 计划强制 msg.value == 0 并走
  // `safeTransferFrom` pull（SubscriptionManager L229/L265）⇒ 续订的 execute value 必须为
  // 0（只有 enable 时那次一次性 approve 授过信）。原生币计划仍带 price。
  const tokenPlan = isTokenPlan(planRes.rows[0].pay_token)
  const callValue = tokenPlan ? 0n : BigInt(priceWei)

  // ⑥ 链下策略预检（target/selector/valueLimit/有效期）—— 目标按轨道 + 按链解析，
  //    必须与 createAutoRenew 写入 session 策略时的 target/selector 完全一致。
  let renewTarget: Address
  if (rail === 'x402') {
    // 轨 A × x402 不成立：x402 是向 escrow 充入**原生币**并按 Deposited 事件记账，
    // ERC-20 计划在此语义下无从扣款（与 aa-session 的 422 同口径，防御性拒绝 + 暂停）。
    if (tokenPlan) {
      await markRenewError(
        subscriber,
        agentId,
        planId,
        chain,
        'ERC-20 priced plans are only supported on the chain rail (the x402 rail tops up the native escrow)',
        { fatal: true },
      )
      return null
    }
    // x402 链下记账走 @0xinfrax/payments，其 x402 结算链由 X402_CHAIN 单一指定 →
    // 与结算链不一致的会在错误的链上充值、却按另一条链记账 → 直接暂停。
    const x402Chain = x402ChainKey()
    if (chain !== x402Chain) {
      await markRenewError(
        subscriber,
        agentId,
        planId,
        chain,
        `x402 rail is only supported on ${x402Chain} (got '${chain}')`,
        { fatal: true },
      )
      return null
    }
    const escrow = escrowFor(chain)
    if (!escrow) {
      await markRenewError(
        subscriber,
        agentId,
        planId,
        chain,
        `x402 escrow address is not configured on '${chain}' (X402_<CHAIN>_ESCROW_ADDRESS missing)`,
        { fatal: true },
      )
      return null
    }
    renewTarget = escrow
  } else {
    renewTarget = subscriptionManagerFor(chain)
  }
  const aa = await loadAaSdk()
  const cfg = getAaChainConfig(chain)
  const policy = parsePolicy(row.policy_json)
  const call = {
    target: renewTarget,
    selector: rail === 'x402' ? ESCROW_DEPOSIT_SELECTOR : SUBSCRIBE_SELECTOR,
    value: callValue,
  }
  const v = aa.validateSessionCall(policy, call, BigInt(nowSec))
  if (!v.ok) {
    // 策略拒绝（白名单/限额/有效期）：配置问题，重试无意义（fatal 直接暂停）
    await markRenewError(subscriber, agentId, planId, chain, `policy denied: ${v.reason}`, { fatal: true })
    return null
  }

  // ⑦ 资金预检（三类资金，实证见 docs/infrax-bundler-restore-handoff.md §5）：
  //    - escrow 余额 → relay A-10 服务费（预扣固定费+预估 gas，实测 ~0.00246 内部测试币/次），
  //      不足 relay 会拒绝/扣费失败 → 直接不提交；
  //    - EntryPoint deposit → UserOp gas（bundler 按实际用量结算，未用部分退还）；
  //    - native 余额 → execute value（订阅费 / x402 的 escrow 充值额）。
  // 与 watchFunding（e4）共用 checkFundingSufficiency，此处为续订实际硬门槛：
  //   escrow ≥ 1×固定费、gas 两类资金至少一项非零（不要求 native ≥ 订阅价，历史口径）。
  const funding = await getAccountFunding(row.account_address, chain)
  const fundingShortages = checkFundingSufficiency(
    funding,
    callValue, // token 计划不消耗原生币（ERC-20 由合约 pull），故为 0n
    relayServiceFeeWeiFor(chain),
    { escrowMargin: 1n, requirePrice: false },
  )
  if (fundingShortages.length > 0) {
    // 资金不足属可自愈状态：挂起 awaiting_gas，不计数失败、不暂停
    await markAwaitingGas(subscriber, agentId, planId, chain, fundingShortages.join('; '))
    return null
  }

  // ⑧ 构造 + 签名 + 上链（先打时间戳防重，失败清空允许重试）
  const sessionKey = decryptApiKey(row.session_key_enc, config.masterEncryptionKey)
  const agentSigner = new aa.PrivateKeySigner(sessionKey)
  const data =
    rail === 'x402'
      ? encodeFunctionData({ abi: ESCROW_DEPOSIT_ABI, functionName: 'deposit', args: [] })
      : encodeFunctionData({ abi: SUBSCRIBE_ABI, functionName: 'subscribe', args: [BigInt(planId)] })
  const op = await aa.buildSessionUserOp({
    client: aaPublicClient(chain),
    chainConfig: cfg,
    account: row.account_address as Address,
    sessionId: row.session_id,
    agentSigner,
    call: { target: renewTarget, value: callValue, data },
    gas: { ...AA_GAS, ...(await estimateFees(chain)) },
  })
  await pool.query(
    `UPDATE aa_auto_renew SET last_renew_at = NOW(), updated_at = NOW()
     WHERE subscriber = $1 AND agent_id = $2 AND plan_id = $3 AND chain = $4`,
    [subscriber.toLowerCase(), agentId, planId, chain],
  )
  // 异步提交（wait:false → 202 + userOpHash）后轮询收据，解耦长连接（infraX REQ-3 口径）
  const result = await submitUserOp(op, { pollMs: 150_000, chain })
  const success = result.status === 'confirmed' && Boolean(result.receipt?.success)
  if (success) {
    const txHash = (result.receipt?.txHash ?? null) as string | null
    // x402 轨道：链上充值已确认 → 走 x402 兜底入账（escrow Deposited 事件，按 tx 幂等）
    // 并续期 fiat_subscriptions（provider='x402'，新一期 = 新行）→ 指针前移到新行
    let fiatSubscriptionId: number | null = null
    if (rail === 'x402') {
      const registered = await paymentsBridge
        .subscribeX402({
          subscriber: String(row.account_address),
          agentId,
          planId,
          period: planPeriod,
          txHash: String(txHash ?? result.userOpHash),
          // 上面已限定 rail='x402' 只在 X402_CHAIN；这里必须是该链的字面量，
          // 而不是 row.chain（两者在上面的校验中已一致）。
          chain: x402ChainKey(),
          verify: verifyAndCredit,
        })
        .catch((err: any) => {
          log.warn(`[aa-renewal] x402 renewal registration failed for ${subscriber}:${agentId}:${planId}:${chain}: ${err.message}`)
          return null
        })
      fiatSubscriptionId = registered?.subscriptionId ?? null
    }
    await pool.query(
      `UPDATE aa_auto_renew SET renew_count = renew_count + 1, last_renew_tx = $2, last_renew_err = NULL,
         renew_fail_count = 0, current_fiat_subscription_id = COALESCE($6, current_fiat_subscription_id),
         renew_log = renew_log || $4::jsonb, updated_at = NOW()
       WHERE subscriber = $1 AND agent_id = $3 AND plan_id = $5 AND chain = $7`,
      [
        subscriber.toLowerCase(),
        result.userOpHash,
        agentId,
        JSON.stringify([
          {
            at: new Date().toISOString(),
            rail,
            chain,
            subscriptionId: Number(cur.subscription_id),
            planId,
            userOpHash: result.userOpHash,
            txHash,
            ...(fiatSubscriptionId ? { fiatSubscriptionId } : {}),
          },
        ]),
        planId,
        fiatSubscriptionId,
        chain,
      ],
    )
    log.info(`[aa-renewal] renewed (${rail}) chain=${chain} plan ${planId} for ${subscriber} (op=${result.userOpHash})`)
    // 充值已上链但链下未续期：**不能重试**（会重复充值）→ 暂停 + 告警等人工对账
    if (rail === 'x402' && fiatSubscriptionId === null) {
      await markRenewError(
        subscriber,
        agentId,
        planId,
        chain,
        `x402 deposit confirmed on-chain (tx=${txHash ?? result.userOpHash}) but off-chain renewal failed — manual reconciliation required`,
        { fatal: true },
      )
      return false
    }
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
            rail, current_subscription_id, current_fiat_subscription_id, last_renew_at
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
