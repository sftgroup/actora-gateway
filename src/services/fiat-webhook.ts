// ---------------------------------------------------------------------------
// Actora Gateway — Stripe 事件 → 平台套餐绑定（tenant-plan）
// ---------------------------------------------------------------------------
// 路由只做验签与 HTTP 映射；这里把校验过的事件翻译成 `bindTenantPlan`。
// 所有归属字段都取自 Stripe 事件（checkout 时由服务端写进 metadata），
// 因此伪造客户端参数无法改归属。
//
// 边界：**Agent 订阅的法币不由平台代收**——开发者在上架时填自己的收款链接
// （`agent_listings.payment_link_url`），前端只做跳转。因此本文件不再处理
// agent 订阅，也不写 `fiat_subscriptions` / `fiat_payouts`；平台 Stripe 只服务
// 「用平台账户买平台自己的套餐」这一种场景（平台即卖方，无第三方收款）。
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

      if (String(meta.purpose ?? '') !== 'tenant-plan') {
        // 平台不代收 Agent 订阅：这类 session 不应再被创建，出现了只留痕。
        log.warn(
          `stripe ${event.type}: ignoring non-tenant-plan session (purpose=${meta.purpose ?? '-'}, agent=${meta.agent_id ?? '-'}); ` +
            'agent subscriptions must use the publisher\'s own payment link'
        )
        return
      }

      const tenantPlanId = String(meta.tenant_plan_id ?? '')
      if (!tenantPlanId) {
        log.warn(`stripe ${event.type}: tenant-plan missing tenant_plan_id (subscriber=${subscriber})`)
        return
      }
      await paymentsBridge.bindTenantPlan({ subscriber, planId: tenantPlanId, reference: providerSubId })
      return
    }

    default:
      // 平台套餐不设到期时间，invoice.* / subscription.* 无需落账。
      log.info(`stripe webhook ignored: ${event.type}`)
  }
}
