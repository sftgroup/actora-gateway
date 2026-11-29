// ---------------------------------------------------------------------------
// Actora U3 — G4 payments 适配层
// ---------------------------------------------------------------------------
// 订阅访问 / 租户配额 / 按次访问 / x402 报价与结算 / Keel gate 走 G4 内部端点。
// 纯函数（挑战组装、header 解析、accept 列表）不产生跨进程 IO，保持本地实现。
// 失败语义与原实现对齐：订阅查询 → false，x402 结算失败透传错误码。
// ---------------------------------------------------------------------------

import { createHash } from 'node:crypto'
import type { Request } from 'express'
import * as accessPay from '../../services/agent-access-pay'
import * as actora402 from '../../services/agent-x402'
import * as keelX402 from '../../services/keel-x402'
import * as subscriptionAccess from '../../services/subscription-access'
import * as tenantQuota from '../../services/tenant-quota'
import type { Actora402ErrorCode, Actora402Quote } from '../../services/agent-x402'
import type { A2AAccessResult } from '../../services/agent-access-pay'
import type { KeelGateOutcome } from '../../services/keel-x402'
import type { QuotaExceeded } from '../../services/tenant-quota'
import { remoteCallsEnabled } from './config'
import { postJson } from './http'

export type { Actora402ErrorCode, Actora402Quote }
export type { A2AAccessResult }
export type { KeelAcceptContext, KeelGateOutcome, KeelSettledInfo } from '../../services/keel-x402'
export type { QuotaExceeded, TenantQuotaLimits } from '../../services/tenant-quota'

/** bigint 不能进 JSON：报价/结算在线上统一用十进制字符串。 */
type WireQuote = Omit<Actora402Quote, 'amount'> & { amount: string }

function toWireQuote(quote: Actora402Quote): WireQuote {
  return { ...quote, amount: quote.amount.toString() }
}

type QuoteResult = Awaited<ReturnType<typeof actora402.quoteActora402>>
type SettleResult = Awaited<ReturnType<typeof actora402.settleActora402>>

export const hasSubscriptionAccess: typeof subscriptionAccess.hasSubscriptionAccess = async (
  subscriber,
  agentId,
  chain = 'bsc',
) => {
  if (!remoteCallsEnabled()) {
    return subscriptionAccess.hasSubscriptionAccess(subscriber, agentId, chain)
  }
  try {
    const out = await postJson<unknown>('paymentsSubscriptionAccess', {
      fn: 'hasSubscriptionAccess',
      args: { subscriber, agentId, chain },
    })
    return out === true
  } catch {
    // 与原实现一致：查询失败按「无权限」处理，下一轮重试。
    return false
  }
}

export const readTenantQuotaLimits: typeof tenantQuota.readTenantQuotaLimits = async (tenantId) => {
  if (!remoteCallsEnabled()) return tenantQuota.readTenantQuotaLimits(tenantId)
  const out = await postJson<{ quotaDaily?: number; quotaMonthly?: number }>(
    'paymentsQuotaLimits',
    { tenantId },
  )
  return {
    quotaDaily: Number(out.quotaDaily ?? 0),
    quotaMonthly: Number(out.quotaMonthly ?? 0),
  }
}

export const checkTenantQuota: typeof tenantQuota.checkTenantQuota = async (tenantId, limits) => {
  if (!remoteCallsEnabled()) return tenantQuota.checkTenantQuota(tenantId, limits)
  const out = await postJson<{ exceeded?: QuotaExceeded | null }>(
    'paymentsQuotaCheck',
    { tenantId, limits },
  )
  return out.exceeded ?? null
}

export const canAccessAgentOrPay: typeof accessPay.canAccessAgentOrPay = async (
  subscriber,
  agentId,
  opts,
) => {
  if (!remoteCallsEnabled()) return accessPay.canAccessAgentOrPay(subscriber, agentId, opts)
  return postJson<A2AAccessResult>('paymentsAccessOrPay', {
    subscriber,
    agentId,
    opts,
  })
}

export const quoteActora402: typeof actora402.quoteActora402 = async (agentId, chainInput) => {
  if (!remoteCallsEnabled()) return actora402.quoteActora402(agentId, chainInput)
  const out = await postJson<{
    ok?: boolean
    quote?: WireQuote
    code?: Actora402ErrorCode
    message?: string
  }>('paymentsX402Quote', { agentId, chain: chainInput })
  if (!out.ok || !out.quote) {
    return {
      ok: false,
      code: out.code ?? 'PAYMENT_INVALID',
      message: out.message ?? 'x402 quote unavailable',
    } satisfies QuoteResult
  }
  return {
    ok: true,
    quote: { ...out.quote, amount: BigInt(out.quote.amount) },
  } satisfies QuoteResult
}

export const settleActora402: typeof actora402.settleActora402 = async (txHash, quote) => {
  if (!remoteCallsEnabled()) return actora402.settleActora402(txHash, quote)
  const out = await postJson<{
    ok?: boolean
    payer?: string
    amount?: string
    refId?: string
    code?: Actora402ErrorCode
    message?: string
  }>('paymentsX402Settle', { txHash, quote: toWireQuote(quote) }, {
    // 同一笔链上交易只会换一次调用：以 txHash 作为跨重试稳定的幂等键。
    idempotencyKey: `x402-settle:${txHash.trim().toLowerCase()}`,
  })
  if (!out.ok) {
    return {
      ok: false,
      code: out.code ?? 'PAYMENT_INVALID',
      message: out.message ?? 'x402 settlement unavailable',
    } satisfies SettleResult
  }
  return {
    ok: true,
    payer: out.payer ?? '',
    amount: BigInt(out.amount ?? '0'),
    refId: out.refId ?? '',
  } satisfies SettleResult
}

/** 平台凭证头与本地 gate 一致地屏蔽，避免被当成「已付费」。 */
const PLATFORM_CREDENTIAL_HEADERS = new Set(['authorization', 'x-api-key', 'x-service-key'])

function forwardableHeaders(req: Request): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [name, value] of Object.entries(req.headers)) {
    if (PLATFORM_CREDENTIAL_HEADERS.has(name.toLowerCase())) continue
    if (Array.isArray(value)) out[name] = value.join(',')
    else if (typeof value === 'string') out[name] = value
  }
  return out
}

/**
 * Keel gate 的幂等键：优先沿用入站请求的 X-Request-Id（客户端重试会复用），
 * 否则按「Agent + 链 + 金额 + 资源」派生稳定值。只用稳定字段：不含 IP（移动
 * 网络切换会换 IP，导致新键 → 重复授权），也不含付款头（402 挑战与付款后
 * 重试是同一逻辑请求；服务端只在 pass 时落幂等记录）。
 */
function keelAuthorizeKey(req: Request, quote: Actora402Quote, resourceUrl: string): string {
  const inbound = String(req.headers['x-request-id'] ?? '').trim()
  if (inbound) return `x402-keel:${inbound}`.slice(0, 200)
  const digest = createHash('sha256')
    .update([quote.agentId, quote.chain, quote.amount.toString(), resourceUrl].join('|'))
    .digest('hex')
    .slice(0, 32)
  return `x402-keel:${digest}`
}

export const authorizeKeelAgentCall: typeof keelX402.authorizeKeelAgentCall = async (
  req,
  quote,
  resourceUrl,
) => {
  if (!remoteCallsEnabled()) return keelX402.authorizeKeelAgentCall(req, quote, resourceUrl)
  return postJson<KeelGateOutcome | null>(
    'paymentsKeelAuthorize',
    {
      quote: toWireQuote(quote),
      resourceUrl,
      request: {
        ip: req.ip,
        path: req.path,
        headers: forwardableHeaders(req),
      },
    },
    { idempotencyKey: keelAuthorizeKey(req, quote, resourceUrl) },
  )
}

// 纯函数：无跨进程依赖，直接复用本地实现（单一来源）。
export const actora402Challenge: typeof actora402.actora402Challenge =
  actora402.actora402Challenge
export const paymentTxFromHeaders: typeof actora402.paymentTxFromHeaders =
  actora402.paymentTxFromHeaders
export const keelX402Accepts: typeof keelX402.keelX402Accepts = keelX402.keelX402Accepts
