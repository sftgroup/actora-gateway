// ---------------------------------------------------------------------------
// Actora Gateway — Payments bridge (Actora side of the generic payments engine)
// ---------------------------------------------------------------------------
// Implements the PaymentStore over Actora's own tables (x402_*, fiat_*) and
// handles the business callbacks (webhook → fiat_subscriptions, x402 subscribe
// registration) that the generic @0xinfrax/payments module intentionally
// does NOT know about. All Actora-specific persistence lives here.
// ---------------------------------------------------------------------------

import type {
  AccessCheckOptions,
  AccessComposerOptions,
  AccessDeductionEntry,
  AccessResource,
  ChainKey,
  PaymentCredit,
  PaymentIntentInput,
  PaymentIntentStatus,
  PaymentStore,
} from '@keelcodes/payments'
import { NATIVE_ASSET } from '@keelcodes/payments'
import { getPool } from '../lib/db'
import { PERIOD_SECONDS } from '../lib/constants'
import { usdToWei } from '../lib/money'
import { chainDataReader, log } from './chain-data-reader'
import { PENDING_RAIL } from './a2a-pay-log'
import { recordSettlement } from './payment-settlements'
import { commitSettlementByReference } from './settlement-commit'
import { applyPlanToTenantRecord } from '../platform/services/tenant-store'
import { createPgReadPorts, type PaymentsBridgePort } from '../shared/contracts'
// payments 0.2.2 起 `ChainKey` 放宽为 `string`（多链）；网关自己的读链层仍按
// chain-config 的链联合收窄 —— 未知链会由 chainDataReader.resolve() 明确抛错。
import { CHAINS, type ChainKey as LocalChainKey } from './chain-config'

// ── Access sub-decisions (PC-1/AX-5 injected composer sources) ─────────────
// 宿主只提供「子判定来源」，OR 组合与优先级交由引擎默认组合器执行。

function resourceAgentId(resource: AccessResource): number {
  return Number(typeof resource === 'object' && resource !== null ? (resource as Record<string, unknown>).agentId : resource)
}

/** off-chain 订阅来源：fiat/x402 镜像表（stripe / x402 定期付费）。 */
async function hasOffchainSubscription(subscriber: string, resource: AccessResource): Promise<boolean> {
  const agentId = resourceAgentId(resource)
  if (!subscriber || !agentId) return false
  try {
    const { rows } = await getPool().query(
      `SELECT 1 FROM fiat_subscriptions
       WHERE subscriber = $1 AND agent_id = $2 AND status = 'active'
         AND (expires_at IS NULL OR expires_at > NOW())
       LIMIT 1`,
      [subscriber.toLowerCase(), agentId]
    )
    return rows.length > 0
  } catch (err) {
    log.warn(`resolveAccess offchain check failed: ${(err as Error).message}`)
    return false
  }
}

/** chain 订阅来源：链上 SubscriptionManager v3（native / 白名单 ERC-20，无 escrow）。 */
async function hasOnchainSubscription(chain: string, subscriber: string, resource: AccessResource): Promise<boolean> {
  const agentId = resourceAgentId(resource)
  if (!subscriber || !agentId) return false
  try {
    return await chainDataReader.hasActiveSubscription(chain as LocalChainKey, subscriber as `0x${string}`, agentId)
  } catch (err) {
    log.warn(`resolveAccess onchain check failed: ${(err as Error).message}`)
    return false
  }
}

/**
 * PC-1/AX-5: 供宿主注入的默认组合器来源（offchain 优先，再链上；任一命中即放行）。
 * 引擎 `resolveAccess({ composer })` 按 `order` 顺序组合，宿主不再自实现判定树。
 */
export function accessComposer(chain: string): AccessComposerOptions {
  return {
    offchain: (subscriber, resource) => hasOffchainSubscription(subscriber, resource),
    chainSub: (subscriber, resource, ch) => hasOnchainSubscription((ch as string) ?? chain, subscriber, resource),
    order: ['offchain', 'chain'],
  }
}

// ── Actora PaymentStore (over Actora tables) ───────────────────────────────
// 2026-10-23：余额账本（x402_balances）已下线（迁移 `053` 删除该表）。`credit` 只落
// `x402_payments` 回执（幂等锚点），不再累加余额；`balanceOf` 恒为 0；
// `deduct` 恒失败（没有可扣余额）。按次费用由 Keel v1 session key 在链上直付。
// `x402_payments` 永久保留（幂等锚点 + 对账依据），不设清理任务。

export class ActoraPaymentStore implements PaymentStore {
  /** 余额模型下线：恒为 0（仅满足 PaymentStore 契约）。 */
  async balanceOf(_address: string, _asset?: string): Promise<bigint> {
    return 0n
  }

  /** 只记录链上付款回执（tx_hash 幂等），不再写余额账本。 */
  async credit(credit: PaymentCredit): Promise<void> {
    await getPool().query(
      `INSERT INTO x402_payments (tx_hash, from_address, amount_wei, chain_id)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (tx_hash) DO NOTHING`,
      [credit.reference.toLowerCase(), credit.payer, credit.amountWei, credit.chainId]
    )
  }

  async isCreditRecorded(reference: string): Promise<boolean> {
    const { rows } = await getPool().query('SELECT 1 FROM x402_payments WHERE tx_hash = $1', [reference.toLowerCase()])
    return rows.length > 0
  }

  /** 余额模型下线：没有可扣余额，恒返回 false。 */
  async deduct(_address: string, _amount: bigint, _asset?: string): Promise<boolean> {
    return false
  }

  /**
   * PC-2/AX-6: 按次扣费审计占位。幂等语义 = `a2a_pay_log` 唯一键
   * (payer, agent_id, ref_id)：`ref_id` 已存在（此前已结算）→ 返回 false，
   * 引擎据此短路（`idempotent: true`），不重复扣费。
   * 占位行 `rail = PENDING_RAIL`，扣费成功后由调用方回填真实 rail；
   * 扣费失败由 `deleteAccessDeduction` 据此回滚。
   */
  async recordAccessDeduction(entry: AccessDeductionEntry): Promise<boolean> {
    const res = await getPool().query(
      `INSERT INTO a2a_pay_log (payer, agent_id, amount_wei, ref_id, rail)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (payer, agent_id, ref_id) DO NOTHING`,
      [entry.subscriber.toLowerCase(), Number(entry.resource), entry.amountWei, entry.refId, PENDING_RAIL]
    )
    return (res.rowCount ?? 0) > 0
  }

  /** PC-2/AX-6: 回滚未完成的审计占位（仅 `PENDING_RAIL` 行，绝不触碰已结算/历史记录）。 */
  async deleteAccessDeduction(refId: string): Promise<void> {
    await getPool().query(`DELETE FROM a2a_pay_log WHERE ref_id = $1 AND rail = $2`, [refId, PENDING_RAIL])
  }

  /** Unified access: off-chain (fiat/x402) first, then on-chain contract. */
  async resolveAccess(subscriber: string, resource: AccessResource, opts?: AccessCheckOptions): Promise<boolean> {
    // 兼容路径（未提供 composer 时引擎回退到此）。判定来源与 accessComposer 共用。
    if (await hasOffchainSubscription(subscriber, resource)) return true
    return hasOnchainSubscription((opts?.chain ?? 'bsc') as string, subscriber, resource)
  }

  /**
   * Record a payment intent (audit trail). Since 0.1.3 the generic engine
   * calls this for every rail (chain / a2a / batch / x402 verify path); the
   * Actora-owned `payment_intents` table (migration 021) is the shared sink.
   */
  async recordIntent(intent: PaymentIntentInput): Promise<void> {
    const { paymentId, method, subscriber, asset, amountWei, currency, chain, status, metadata } = intent
    if (!paymentId) return
    await getPool().query(
      `INSERT INTO payment_intents (intent_id, method, subscriber, asset, amount_wei, currency, chain, status, metadata)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       ON CONFLICT (intent_id) DO NOTHING`,
      [
        paymentId,
        method,
        subscriber?.toLowerCase() ?? null,
        asset ?? null,
        amountWei !== undefined ? String(amountWei) : null,
        currency ?? null,
        chain ?? null,
        status ?? 'created',
        metadata ? JSON.stringify(metadata) : null,
      ]
    )
  }

  /** Advance a payment intent's lifecycle (a2a / batch settle → paid). */
  async updateIntentStatus(paymentId: string, status: PaymentIntentStatus): Promise<void> {
    await getPool().query(
      `UPDATE payment_intents SET status = $2, updated_at = NOW() WHERE intent_id = $1`,
      [paymentId, status]
    )
  }
}

export const actoraPaymentStore = new ActoraPaymentStore()

// ── Payments bridge: business callbacks from the generic engine ────────────
// payments 0.3.0 起引擎移除 fiat（Stripe）与 MPP 两条 rail。`fiat_subscriptions`
// 仍用来承载 **x402 记账**；Stripe 只剩平台自营套餐（tenant-plan）的 checkout，
// webhook 只调用 `bindTenantPlan`。Agent 订阅的法币走开发者自备收款链接，
// 平台不代收、不落应收台账。

export class PaymentsBridge {
  /** Register/refresh an x402 (native-token period) subscription. */
  async registerX402Subscription(input: {
    subscriber: string
    agentId: number
    planId: number
    period: string
    txHash: string
    chain: ChainKey
  }): Promise<{ id: number; subscriber: string; agent_id: number; expires_at: Date }> {
    const seconds = PERIOD_SECONDS[input.period] ?? PERIOD_SECONDS.month
    const { rows } = await getPool().query(
      `INSERT INTO fiat_subscriptions (subscriber, agent_id, plan_id, provider, provider_sub_id, status, period, starts_at, expires_at)
       VALUES ($1, $2, $3, 'x402', $4, 'active', $5, NOW(), NOW() + ($6 * INTERVAL '1 second'))
       ON CONFLICT (provider_sub_id) DO UPDATE
         SET status = 'active', period = $5, expires_at = NOW() + ($6 * INTERVAL '1 second'), updated_at = NOW()
       RETURNING id, subscriber, agent_id, expires_at`,
      [input.subscriber.toLowerCase(), input.agentId, input.planId, input.txHash.toLowerCase(), input.period, seconds]
    )
    const sub = rows[0]
    log.info(`registerX402Subscription(subscriber=${input.subscriber}, agentId=${input.agentId}, planId=${input.planId}, period=${input.period}, tx=${input.txHash}) → id=${sub.id}, expires=${sub.expires_at.toISOString()}`)
    return sub
  }

  /**
   * Full x402 subscription rail: verify the on-chain payment, enforce that the
   * payer is the subscriber and covers the plan price, then register access.
   * Shared by `POST /api/v1/x402/subscribe` and the unified
   * `POST /api/v1/payments` (method='x402').
   * @returns the registered subscription + credited amount, or null when the
   *          payment is not a valid x402 payment for this subscriber.
   */
  async subscribeX402(input: {
    subscriber: string
    agentId: number
    planId: number
    period?: string
    txHash: string
    chain: ChainKey
    /** 可选：把订阅付款归到某个 job（复杂项目预留）。 */
    jobId?: string
    /** 可选：job 内的 milestone 序号，缺省 0。 */
    milestoneId?: number
    /**
     * ERC-20 订阅：最少到账数量（代币最小单位，由调用方按计划美元价折算）。
     * 给了它就不再按原生币 `plan.price` 比较。
     */
    expectedUnits?: bigint
    verify: (txHash: string, chain: ChainKey) => Promise<bigint | null>
  }): Promise<{ subscriptionId: number; expiresAt: string; creditedWei: string } | null> {
    const credited = await input.verify(input.txHash, input.chain)
    if (credited === null) return null
    const { rows: payRows } = await getPool().query(
      'SELECT from_address, chain_id FROM x402_payments WHERE tx_hash = $1',
      [input.txHash.toLowerCase()]
    )
    const from = (payRows[0]?.from_address ?? '').toLowerCase()
    if (!from || from !== input.subscriber.toLowerCase()) return null
    if (input.expectedUnits !== undefined) {
      if (credited < input.expectedUnits) return null
    } else {
      try {
        if (input.agentId < 0) {
          // Centralized agent — plan price lives in central_plans (no on-chain plan).
          const { rows } = await getPool().query(
            `SELECT price_wei FROM central_plans WHERE id = $1 AND agent_id = $2 AND active = true`,
            [input.planId, input.agentId]
          )
          if (rows.length && credited < BigInt(String(rows[0].price_wei))) return null
        } else {
          const plan = await chainDataReader.getPlan(input.chain as LocalChainKey, input.planId)
          if (credited < plan.price) return null
        }
      } catch { /* plan lookup is best-effort */ }
    }
    const sub = await this.registerX402Subscription({
      subscriber: from,
      agentId: input.agentId,
      planId: input.planId,
      period: input.period ?? 'month',
      txHash: input.txHash,
      chain: input.chain,
    })

    // WS9：订阅付款同时落结算记录（reference = txHash），并异步写链上 SettlementRegistry，
    // 让 B 端订阅路径也有结算/信誉数据。结算属辅助链路：失败只记日志，不影响订阅结果。
    try {
      const { created } = await recordSettlement({
        reference: input.txHash.toLowerCase(),
        chainId:
          Number(payRows[0]?.chain_id ?? 0) || CHAINS[input.chain as LocalChainKey]?.chainId || 0,
        chain: String(input.chain),
        payer: from,
        amountWei: credited.toString(),
        asset: NATIVE_ASSET,
        method: 'x402',
        metadata: {
          agentId: input.agentId,
          planId: input.planId,
          rail: 'x402',
          purpose: 'agent-subscription',
        },
        jobId: input.jobId,
        milestoneId: input.milestoneId,
        txHash: input.txHash,
      })
      if (created) void commitSettlementByReference(input.txHash.toLowerCase())
    } catch (err) {
      log.warn(`subscribeX402 settlement record failed: ${(err as Error).message}`)
    }

    return { subscriptionId: sub.id, expiresAt: sub.expires_at.toISOString(), creditedWei: credited.toString() }
  }

  // ── Tenant-plan purchases (R19.3 / D11) ───────────────────────────────────
  // Platform subscription tiers live in the `plans` table (UUID, USD pricing);
  // buying one binds it onto the tenant (plan_id + quota_daily) — the quota
  // billing then flows through the R18 updateQuota pipeline. Only the engine
  // verifies payments; Actora only binds.

  /** USD price of a platform plan → wei (uses FIAT_TOKEN_USD_PRICE). */
  async resolveTenantPlanAmountWei(planId: string): Promise<{ priceWei: bigint; slug: string } | null> {
    const { rows } = await getPool().query(
      `SELECT price_monthly, slug FROM plans WHERE id = $1 AND is_active = true`,
      [planId]
    )
    if (!rows.length) return null
    const usd = parseFloat(String(rows[0].price_monthly))
    if (!Number.isFinite(usd) || usd <= 0) return null
    const priceWei = usdToWei(usd)
    return { priceWei, slug: rows[0].slug }
  }

  /** USD price of a platform plan → Stripe 最小单位（美分，向上取整）。 */
  async resolveTenantPlanFiatCents(planId: string): Promise<{ cents: number; slug: string } | null> {
    const { rows } = await getPool().query(
      `SELECT price_monthly, slug FROM plans WHERE id = $1 AND is_active = true`,
      [planId]
    )
    if (!rows.length) return null
    const usd = parseFloat(String(rows[0].price_monthly))
    if (!Number.isFinite(usd) || usd <= 0) return null
    return { cents: Math.ceil(usd * 100), slug: rows[0].slug }
  }

  /**
   * Bind a purchased platform plan onto the tenant (D6/D11): the order callback
   * only updates `plan_id` / `quota_daily`; billing keeps flowing through the
   * R18 updateQuota pipeline. Idempotent by nature (re-runs overwrite).
   * @throws when the tenant or plan does not exist / plan is inactive.
   */
  async bindTenantPlan(input: {
    subscriber: string
    planId: string
    reference: string
  }): Promise<{ tenantId: string; planSlug: string; quotaDaily: string }> {
    const tenantId =
      (await createPgReadPorts(getPool()).tenants.findByWallet(input.subscriber))?.id ?? null
    if (!tenantId) throw new Error(`bindTenantPlan: tenant not found for ${input.subscriber}`)
    // 限额三项（日配额 / RPM / 并发）必须随套餐一起落到 tenants，否则
    // auth 中间件读到的仍是旧档位 —— 统一走 applyPlanToTenantRecord。
    const applied = await applyPlanToTenantRecord(tenantId, input.planId, { resetQuota: true })
    if (!applied) throw new Error(`bindTenantPlan: plan ${input.planId} not found or inactive`)
    log.info(`bindTenantPlan(subscriber=${input.subscriber}, plan=${input.planId}, ref=${input.reference}) → tenant=${applied.tenantId}, slug=${applied.planSlug}`)
    return { tenantId: applied.tenantId, planSlug: applied.planSlug, quotaDaily: applied.quotaDaily }
  }

  /**
   * Full tenant-plan chain/x402 rail: verify the on-chain payment, enforce the
   * payer is the tenant wallet and that the credited amount covers the plan
   * price, then bind the plan. Shared by `POST /api/v1/payments`
   * (purpose='tenant-plan', method='chain' | 'x402').
   * @returns the bound plan, or null when the tx is not a valid payment.
   */
  async buyTenantPlan(input: {
    subscriber: string
    planId: string
    txHash: string
    chain: ChainKey
    verify: (txHash: string, chain: ChainKey) => Promise<bigint | null>
  }): Promise<{ tenantId: string; planSlug: string; quotaDaily: string } | null> {
    const planAmount = await this.resolveTenantPlanAmountWei(input.planId)
    if (!planAmount) return null
    const credited = await input.verify(input.txHash, input.chain)
    if (credited === null || credited < planAmount.priceWei) return null
    const { rows: payRows } = await getPool().query(
      'SELECT from_address FROM x402_payments WHERE tx_hash = $1',
      [input.txHash.toLowerCase()]
    )
    const from = (payRows[0]?.from_address ?? '').toLowerCase()
    if (!from || from !== input.subscriber.toLowerCase()) return null
    return this.bindTenantPlan({ subscriber: from, planId: input.planId, reference: input.txHash })
  }
}

export const paymentsBridge = new PaymentsBridge()

// ── P3-3b 序2：G5 → G4 端口薄绑定 ──────────────────────────────────────────
// bindTenantPlan 是 PaymentsBridge 的类方法：必须用箭头函数包裹以保留 this，
// 直接赋值 `{ bindTenantPlan: paymentsBridge.bindTenantPlan }` 运行时丢 this。
// 返回值 { tenantId, planSlug, quotaDaily } 与 BindTenantPlanResultLite 同构。
export const paymentsBridgePort: PaymentsBridgePort = {
  bindTenantPlan: (input) => paymentsBridge.bindTenantPlan(input),
}
