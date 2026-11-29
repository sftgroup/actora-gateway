// ---------------------------------------------------------------------------
// Actora Gateway — MCP subscription tool handlers (SDK-backed via ChainDataReader)
// ---------------------------------------------------------------------------

import { ethers } from 'ethers'
import type { Address } from 'viem'
import { config } from '../../../../../config'
import { chainDataReader } from '../../../../../services/chain-data-reader'
import { hasSubscriptionAccess } from '../../../../../entries/u3-http-clients/payments'
import { ZERO_ADDRESS } from '../../../../../lib/constants'
import type { ToolHandler } from '../types'

/** ERC8004SubscriptionManager.BillingPeriod 枚举（日/周/月/季/年）。 */
const BILLING_PERIOD_ENUM: Record<string, number> = {
  day: 0,
  week: 1,
  month: 2,
  quarter: 3,
  year: 4,
}

export const subscriptionHandlers: Record<string, ToolHandler> = {
  'actora_subscription_plans': async ({ args, ck, chainLabel, chainId }) => {
    const planId = Number(args.planId)
    const plan = await chainDataReader.getPlan(ck, planId)
    return {
      planId: plan.planId, agentId: plan.agentId, creator: plan.creator,
      price: plan.price.toString(), period: plan.period, active: plan.active,
      payToken: plan.payToken, trialDays: plan.trialDays,
      name: plan.name, description: plan.description, planType: plan.planType,
      subscriptionPrice: plan.subscriptionPrice.toString(), usagePrice: plan.usagePrice.toString(),
      billingPeriod: plan.billingPeriod, maxUsage: plan.maxUsage.toString(),
      totalUsageLimit: plan.totalUsageLimit.toString(), platformFeePercentage: plan.platformFeePercentage,
      chain: chainLabel, chainId,
    }
  },
  'actora_subscription_check': async ({ args, ck, chainLabel, chainId }) => {
    // Accept both 'subscriberAddress' and 'subscriber' parameter names
    const subscriber = (args.subscriberAddress || args.subscriber || args.subscriber_address) as string
    const subscriberAddr = ethers.getAddress(subscriber)
    const ok = await hasSubscriptionAccess(subscriberAddr, Number(args.agentId), ck)
    return { active: ok, subscriber: subscriberAddr, agentId: Number(args.agentId), chain: chainLabel, chainId }
  },
  'actora_subscription_detail': async ({ args, ck, chainLabel, chainId }) => {
    const d = await chainDataReader.getSubscriptionDetail(ck, Number(args.subscriptionId))
    if (!d) return { error: `Subscription ${args.subscriptionId} not found`, chain: chainLabel, chainId }
    return {
      subscriptionId: d.subscriptionId, planId: d.planId, subscriber: d.subscriber, agentId: d.agentId,
      status: d.status, planType: d.planType,
      startedAt: d.startedAt, nextBillingDate: d.nextBillingDate, endDate: d.endDate,
      period: d.period, payToken: d.payToken,
      amountPaid: d.amountPaid > 2n ** 53n ? d.amountPaid.toString() : Number(d.amountPaid),
      currentPeriodUsage: d.currentPeriodUsage.toString(),
      totalUsage: d.totalUsage.toString(),
      remainingUsage: d.remainingUsage.toString(),
      lastPaymentDate: d.lastPaymentDate,
      chain: chainLabel, chainId,
    }
  },
  'actora_subscription_my_list': async ({ args, ck, chainLabel, chainId }) => {
    const user = args.userAddress as string
    const ids = await chainDataReader.getUserSubscriptions(ck, user as Address)
    return { subscriptionIds: ids, user, chain: chainLabel, chainId }
  },
  'actora_subscription_subscribe': async ({ args, ck, chainLabel, chainId }) => {
    // R1：订阅必须在浏览器里由订阅者钱包签名（链上 pull + approve），网关没有
    // 代签权限。返回可打开的链接，避免模型把「已订阅」当成已生效。
    const planId = Number(args.planId)
    if (!Number.isInteger(planId) || planId <= 0) {
      return { error: 'planId must be a positive integer', chain: chainLabel, chainId }
    }
    let plan: Awaited<ReturnType<typeof chainDataReader.getPlan>>
    try {
      plan = await chainDataReader.getPlan(ck, planId)
    } catch {
      return { error: `Plan ${planId} not found on ${chainLabel}`, planId, chain: chainLabel, chainId }
    }
    if (!plan?.active) {
      return { error: `Plan ${planId} is not active on ${chainLabel}`, planId, chain: chainLabel, chainId }
    }
    const agentId = Number(plan.agentId)
    return {
      planId,
      agentId,
      chain: chainLabel,
      chainId,
      price: plan.price.toString(),
      period: plan.period,
      authorizeUrl: `${config.oauthIssuer}/marketplace/agent/${agentId}?chain=${encodeURIComponent(ck)}`,
      retryHint: 'Open authorizeUrl in a browser, connect the subscriber wallet and subscribe to this plan. Then call actora_subscription_my_list to verify.',
    }
  },
  'actora_subscription_cancel': async ({ chain, chainLabel, chainId }) => {
    return { _writeOp: true, message: `WRITE. Cancel via wallet client on ${chainLabel}.`, contract: chain.subscriptionManager, chain: chainLabel, chainId }
  },
  'actora_subscription_release': async ({ chainLabel, chainId }) => {
    return { error: 'release is not supported: ERC8004SubscriptionManager settles payments on subscribe/renew (no escrow)', chain: chainLabel, chainId }
  },
  'actora_subscription_fee': async ({ ck, chainLabel, chainId }) => {
    const fee = await chainDataReader.platformFeeBps(ck)
    return { platformFeeBps: fee, chain: chainLabel, chainId }
  },
  'actora_subscription_create_plan': async ({ args, chain, chainLabel, chainId }) => {
    const period = String(args.period ?? 'month')
    const billingPeriod = BILLING_PERIOD_ENUM[period]
    if (billingPeriod === undefined) {
      return { error: `period must be one of: ${Object.keys(BILLING_PERIOD_ENUM).join(', ')}`, chain: chainLabel, chainId }
    }
    const agentId = Number(args.agentId)
    return {
      _writeOp: true,
      message: `WRITE. Create plan via wallet client on ${chainLabel}.`,
      contract: chain.subscriptionManager,
      args: {
        agentId,
        name: String(args.name ?? `Plan #${agentId}`),
        description: String(args.description ?? ''),
        planType: Number(args.planType ?? 0),
        token: args.payToken ? String(args.payToken) : ZERO_ADDRESS,
        subscriptionPrice: String(args.price ?? args.subscriptionPrice ?? '0'),
        usagePrice: String(args.usagePrice ?? '0'),
        billingPeriod,
        maxUsage: String(args.maxUsage ?? '0'),
        totalUsageLimit: String(args.totalUsageLimit ?? '0'),
      },
      chain: chainLabel,
      chainId,
    }
  },
}
