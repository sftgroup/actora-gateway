// Actora Gateway — Stripe 事件 → 平台套餐绑定单测
// 口径：平台 Stripe 只服务 tenant-plan（B 端买平台自己的套餐）。
//       Agent 订阅的法币走开发者自备收款链接，平台不代收 → 一律忽略。
// 桥接层与日志全 mock，不碰 DB / 网络。
import { describe, it, expect, beforeEach, vi } from 'vitest'

const bindTenantPlanMock = vi.hoisted(() => vi.fn())

vi.mock('../src/services/chain-data-reader', () => ({
  log: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
}))

import { bindPaymentsBridgePort } from '../src/shared/contracts'
import { handleStripeEvent } from '../src/services/fiat-webhook'

function event(type: string, object: Record<string, unknown>) {
  return { id: 'evt_1', type, object }
}

const TENANT_META = {
  purpose: 'tenant-plan',
  subscriber: 'tenant@example.com',
  tenant_plan_id: 'plan_pro',
}

beforeEach(() => {
  bindTenantPlanMock.mockReset().mockResolvedValue(undefined)
  bindPaymentsBridgePort({ bindTenantPlan: bindTenantPlanMock })
})

describe('checkout.session.completed — tenant-plan', () => {
  it('按 metadata 绑定套餐，reference 取 subscription id', async () => {
    await handleStripeEvent(
      event('checkout.session.completed', {
        id: 'cs_1',
        subscription: 'sub_1',
        metadata: TENANT_META,
      })
    )

    expect(bindTenantPlanMock).toHaveBeenCalledWith({
      subscriber: 'tenant@example.com',
      planId: 'plan_pro',
      reference: 'sub_1',
    })
  })

  it('无 subscription → reference 退回 session id', async () => {
    await handleStripeEvent(event('checkout.session.completed', { id: 'cs_2', metadata: TENANT_META }))
    expect(bindTenantPlanMock).toHaveBeenCalledWith({
      subscriber: 'tenant@example.com',
      planId: 'plan_pro',
      reference: 'cs_2',
    })
  })

  it('async_payment_succeeded 走同一路径', async () => {
    await handleStripeEvent(
      event('checkout.session.async_payment_succeeded', {
        id: 'cs_3',
        subscription: 'sub_3',
        metadata: TENANT_META,
      })
    )
    expect(bindTenantPlanMock).toHaveBeenCalledWith({
      subscriber: 'tenant@example.com',
      planId: 'plan_pro',
      reference: 'sub_3',
    })
  })

  it('缺少 subscriber 或 session 标识 → 不绑定', async () => {
    await handleStripeEvent(
      event('checkout.session.completed', { id: 'cs_4', metadata: { purpose: 'tenant-plan' } })
    )
    await handleStripeEvent(
      event('checkout.session.completed', { metadata: { ...TENANT_META, subscriber: '' } })
    )
    expect(bindTenantPlanMock).not.toHaveBeenCalled()
  })

  it('缺 tenant_plan_id → 不绑定', async () => {
    await handleStripeEvent(
      event('checkout.session.completed', {
        id: 'cs_5',
        subscription: 'sub_5',
        metadata: { purpose: 'tenant-plan', subscriber: 'tenant@example.com' },
      })
    )
    expect(bindTenantPlanMock).not.toHaveBeenCalled()
  })
})

describe('Agent 订阅事件 → 平台不代收', () => {
  it('purpose=agent-subscription → 忽略（不落账、不绑定）', async () => {
    await handleStripeEvent(
      event('checkout.session.completed', {
        id: 'cs_6',
        subscription: 'sub_6',
        metadata: { purpose: 'agent-subscription', subscriber: '0xabc', agent_id: '42', plan_id: '7' },
      })
    )
    expect(bindTenantPlanMock).not.toHaveBeenCalled()
  })

  it('缺 purpose 的历史 session → 同样忽略', async () => {
    await handleStripeEvent(
      event('checkout.session.completed', {
        id: 'cs_7',
        subscription: 'sub_7',
        metadata: { subscriber: '0xabc', agent_id: '42' },
      })
    )
    expect(bindTenantPlanMock).not.toHaveBeenCalled()
  })
})

describe('其余事件', () => {
  it('invoice.* / subscription.* → 不做任何写入', async () => {
    await handleStripeEvent(event('invoice.paid', { id: 'in_1', subscription: 'sub_1', amount_paid: 1250 }))
    await handleStripeEvent(event('invoice.payment_failed', { subscription: 'sub_1' }))
    await handleStripeEvent(event('customer.subscription.deleted', { id: 'sub_1' }))
    expect(bindTenantPlanMock).not.toHaveBeenCalled()
  })
})
