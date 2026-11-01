// Actora Gateway — Stripe 事件落账单测（法币订阅轨）
// 覆盖：checkout 激活+首期应收、invoice.paid 续期与去重、payment_failed/deleted
//       状态迁移、未知订阅与缺 metadata 的静默忽略。
// 桥接层与日志全 mock，不碰 DB / 网络。
import { describe, it, expect, beforeEach, vi } from 'vitest'

const activateMock = vi.hoisted(() => vi.fn())
const payoutMock = vi.hoisted(() => vi.fn())
const extendMock = vi.hoisted(() => vi.fn())
const statusMock = vi.hoisted(() => vi.fn())
const findMock = vi.hoisted(() => vi.fn())

vi.mock('../src/services/payments-bridge', () => ({
  paymentsBridge: {
    activateStripeSubscription: activateMock,
    recordFiatPayout: payoutMock,
    extendStripeSubscription: extendMock,
    setStripeSubscriptionStatus: statusMock,
    findStripeSubscription: findMock,
  },
}))

vi.mock('../src/services/chain-data-reader', () => ({
  log: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
}))

import { handleStripeEvent } from '../src/services/fiat-webhook'

function event(type: string, object: Record<string, unknown>) {
  return { id: 'evt_1', type, object }
}

const SESSION_META = {
  subscriber: '0xABC',
  agent_id: '42',
  plan_id: '7',
  chain: 'bsc',
  period: 'month',
}

beforeEach(() => {
  activateMock.mockReset().mockResolvedValue(11)
  payoutMock.mockReset().mockResolvedValue(true)
  extendMock.mockReset().mockResolvedValue(undefined)
  statusMock.mockReset().mockResolvedValue(undefined)
  findMock.mockReset().mockResolvedValue(null)
})

describe('checkout.session.completed', () => {
  it('激活订阅并记首期应收（金额取自 Stripe，不读客户端）', async () => {
    await handleStripeEvent(
      event('checkout.session.completed', {
        id: 'cs_1',
        subscription: 'sub_1',
        invoice: 'in_1',
        amount_total: 1250,
        currency: 'USD',
        metadata: SESSION_META,
      })
    )

    expect(activateMock).toHaveBeenCalledWith({
      subscriber: '0xABC',
      agentId: 42,
      planId: 7,
      providerSubId: 'sub_1',
      amountCents: 1250,
      currency: 'USD',
      period: 'month',
      chain: 'bsc',
    })
    expect(payoutMock).toHaveBeenCalledWith({
      subscriptionId: 11,
      agentId: 42,
      chain: 'bsc',
      amountCents: 1250,
      currency: 'USD',
      invoiceId: 'in_1',
    })
  })

  it('没有 invoice id → 只激活，应收交给 invoice.paid（避免双计）', async () => {
    await handleStripeEvent(
      event('checkout.session.completed', {
        id: 'cs_1',
        subscription: 'sub_1',
        amount_total: 1250,
        currency: 'usd',
        metadata: SESSION_META,
      })
    )
    expect(activateMock).toHaveBeenCalledTimes(1)
    expect(payoutMock).not.toHaveBeenCalled()
  })

  it('缺少归属 metadata → 不落账', async () => {
    await handleStripeEvent(
      event('checkout.session.completed', { id: 'cs_1', subscription: 'sub_1', metadata: {} })
    )
    expect(activateMock).not.toHaveBeenCalled()
    expect(payoutMock).not.toHaveBeenCalled()
  })

  it('无 subscription 也无 id → 不落账', async () => {
    await handleStripeEvent(event('checkout.session.completed', { metadata: SESSION_META }))
    expect(activateMock).not.toHaveBeenCalled()
  })

  it('async_payment_succeeded 走同一路径', async () => {
    await handleStripeEvent(
      event('checkout.session.async_payment_succeeded', {
        id: 'cs_2',
        subscription: 'sub_2',
        amount_total: 999,
        currency: 'usd',
        metadata: SESSION_META,
      })
    )
    expect(activateMock).toHaveBeenCalledTimes(1)
  })
})

describe('invoice.paid', () => {
  it('未知订阅 → 忽略（不重投、不报错）', async () => {
    findMock.mockResolvedValue(null)
    await handleStripeEvent(event('invoice.paid', { id: 'in_9', subscription: 'sub_x', amount_paid: 1250 }))
    expect(payoutMock).not.toHaveBeenCalled()
    expect(extendMock).not.toHaveBeenCalled()
  })

  it('新一期账单 → 记应收并续期', async () => {
    findMock.mockResolvedValue({ id: 11, agent_id: 42, plan_id: 7, chain: 'bsc', period: 'month' })
    payoutMock.mockResolvedValue(true)

    await handleStripeEvent(
      event('invoice.paid', { id: 'in_2', subscription: 'sub_1', amount_paid: 1250, currency: 'usd' })
    )

    expect(payoutMock).toHaveBeenCalledWith({
      subscriptionId: 11,
      agentId: 42,
      chain: 'bsc',
      amountCents: 1250,
      currency: 'usd',
      invoiceId: 'in_2',
    })
    expect(extendMock).toHaveBeenCalledWith('sub_1', 1250, 'usd')
  })

  it('重复 / 首期已落账（invoice_id 冲突）→ 不重复续期', async () => {
    findMock.mockResolvedValue({ id: 11, agent_id: 42, plan_id: 7, chain: 'bsc', period: 'month' })
    payoutMock.mockResolvedValue(false)

    await handleStripeEvent(
      event('invoice.paid', { id: 'in_1', subscription: 'sub_1', amount_paid: 1250, currency: 'usd' })
    )
    expect(extendMock).not.toHaveBeenCalled()
  })

  it('缺少 subscription → 直接忽略', async () => {
    await handleStripeEvent(event('invoice.paid', { id: 'in_1' }))
    expect(findMock).not.toHaveBeenCalled()
  })
})

describe('状态类事件', () => {
  it('invoice.payment_failed → past_due', async () => {
    await handleStripeEvent(event('invoice.payment_failed', { subscription: 'sub_1' }))
    expect(statusMock).toHaveBeenCalledWith('sub_1', 'past_due')
  })

  it('customer.subscription.deleted → cancelled', async () => {
    await handleStripeEvent(event('customer.subscription.deleted', { id: 'sub_1' }))
    expect(statusMock).toHaveBeenCalledWith('sub_1', 'cancelled')
  })

  it('未识别事件 → 不做任何写入', async () => {
    await handleStripeEvent(event('customer.created', { id: 'cus_1' }))
    expect(activateMock).not.toHaveBeenCalled()
    expect(payoutMock).not.toHaveBeenCalled()
    expect(statusMock).not.toHaveBeenCalled()
  })
})
