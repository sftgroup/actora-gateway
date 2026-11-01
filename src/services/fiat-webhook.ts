// ---------------------------------------------------------------------------
// Actora Gateway — Stripe 事件 → 订阅状态（法币订阅轨的业务侧）
// ---------------------------------------------------------------------------
// 路由只做验签与 HTTP 映射；这里把校验过的事件翻译成 fiat_subscriptions /
// fiat_payouts 的写入。所有归属字段都取自 Stripe 事件（checkout 时由服务端
// 写进 metadata），因此伪造客户端参数无法改归属或金额。
//
// 幂等：
//   - fiat_subscriptions.provider_sub_id 唯一 → checkout / invoice 重复事件只更新
//   - fiat_payouts.invoice_id 唯一 → 同一期账单只记一次应收
//   - 首期账单在 checkout 事件里落账，invoice.paid 遇到冲突即跳过续期（避免双计）
// ---------------------------------------------------------------------------

import type { StripeEvent } from './stripe'
import { paymentsBridge } from './payments-bridge'
import { log } from './chain-data-reader'

export async function handleStripeEvent(event: StripeEvent): Promise<void> {
  switch (event.type) {
    case 'checkout.session.completed':
    case 'checkout.session.async_payment_succeeded': {
      const session = event.object
      const meta = (session.metadata ?? {}) as Record<string, string>
      const subscriber = String(meta.subscriber ?? '')
      const providerSubId = String(session.subscription ?? session.id ?? '')
      if (!subscriber || !providerSubId) return

      // B 端套餐（tenant-plan）：只绑定套餐，不进 fiat_subscriptions
      // （该表以 agent_id 为主键维度）。套餐本身无到期时间，续期无需重复落账。
      if (String(meta.purpose ?? '') === 'tenant-plan') {
        const tenantPlanId = String(meta.tenant_plan_id ?? '')
        if (!tenantPlanId) {
          log.warn(`stripe ${event.type}: tenant-plan missing tenant_plan_id (subscriber=${subscriber})`)
          return
        }
        await paymentsBridge.bindTenantPlan({ subscriber, planId: tenantPlanId, reference: providerSubId })
        return
      }

      const agentId = Number(meta.agent_id ?? 0)
      const planId = Number(meta.plan_id ?? 0)
      if (!agentId || !planId) {
        log.warn(`stripe ${event.type}: missing metadata (agent=${meta.agent_id}, plan=${meta.plan_id})`)
        return
      }
      const amountCents = Number(session.amount_total ?? 0)
      const currency = String(session.currency ?? 'usd')
      const period = String(meta.period ?? 'month')
      const chain = meta.chain ? String(meta.chain) : null
      const subscriptionId = await paymentsBridge.activateStripeSubscription({
        subscriber, agentId, planId, providerSubId, amountCents, currency, period, chain,
      })
      // 首期应收：只有知道 invoice id 时才记，否则交给 invoice.paid（避免漏记或双计）。
      const invoiceId = String(session.invoice ?? '')
      if (invoiceId) {
        await paymentsBridge.recordFiatPayout({
          subscriptionId, agentId, chain, amountCents, currency, invoiceId,
        })
      }
      return
    }

    case 'invoice.paid': {
      const invoice = event.object
      const providerSubId = String(invoice.subscription ?? '')
      if (!providerSubId) return
      const sub = await paymentsBridge.findStripeSubscription(providerSubId)
      if (!sub) {
        // 可能是别的系统（或本网关重启前）的订阅：忽略但要留痕，返回 200 不重试。
        log.warn(`stripe invoice.paid: unknown subscription ${providerSubId}`)
        return
      }
      const amountCents = Number(invoice.amount_paid ?? 0)
      const currency = String(invoice.currency ?? 'usd')
      const inserted = await paymentsBridge.recordFiatPayout({
        subscriptionId: sub.id,
        agentId: sub.agent_id,
        chain: sub.chain,
        amountCents,
        currency,
        invoiceId: String(invoice.id ?? ''),
      })
      if (!inserted) return // 首期已在 checkout 落账，或事件重复
      await paymentsBridge.extendStripeSubscription(providerSubId, amountCents, currency)
      return
    }

    case 'invoice.payment_failed': {
      const providerSubId = String(event.object.subscription ?? '')
      if (providerSubId) await paymentsBridge.setStripeSubscriptionStatus(providerSubId, 'past_due')
      return
    }

    case 'customer.subscription.deleted': {
      const providerSubId = String(event.object.id ?? '')
      if (providerSubId) await paymentsBridge.setStripeSubscriptionStatus(providerSubId, 'cancelled')
      return
    }

    default:
      log.info(`stripe webhook ignored: ${event.type}`)
  }
}
