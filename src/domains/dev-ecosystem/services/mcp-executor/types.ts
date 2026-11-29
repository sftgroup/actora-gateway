// ---------------------------------------------------------------------------
// Actora Gateway — MCP executor shared types
// ---------------------------------------------------------------------------

import type { Actora402Quote } from '../../../../entries/u3-http-clients/payments'
import type { ChainInfo, ChainKey } from '../../../../services/chain-config'

/** X-Api-Key 解析出的无钱包租户（Stripe 订阅者）。 */
export interface ApiKeyTenant {
  id: string
  walletAddress: string
  planId: string
  planSlug: string
  quotaDaily: number
}

/** Keel gate 的最小结果契约（避免 executor 直接依赖外部包类型）。 */
export type PaymentGatePayee = { payTo: string; includeSolana: boolean }
export type PaymentGateSettled = {
  chain: string
  txHash: string
  payer: string
  amountWei: string
  payTo: string
}
export type PaymentGateResult =
  | { action: 'pass'; headers?: Record<string, string>; settled?: PaymentGateSettled }
  | {
      action: 'challenge'
      status: number
      headers: Record<string, string>
      body: unknown
      /** 本次挑战实际下发的 accept 上下文（开发者自有 payTo / 平台自营 Agent 的平台地址）。 */
      payee?: PaymentGatePayee
    }
  | { action: 'quota_exhausted'; remaining: number }
  | { action: 'daily_limit'; used: number; limit: number }
  | { action: 'rate_limited'; retryAfter: number }
  | { action: 'payee_not_configured' }
  | { action: 'payee_not_ready'; payTo: string; status: string | null }
  | { action: 'payee_unavailable' }

/** 单个 MCP 工具 handler 的入参上下文。 */
export interface ToolCtx {
  name: string
  args: Record<string, unknown>
  ck: ChainKey
  chain: ChainInfo
  chainLabel: string
  chainId: number
  clientIp?: string
  paymentTx?: string
  /** X-Api-Key 解析出的无钱包租户（Stripe 订阅者）。 */
  apiKeyTenant?: ApiKeyTenant
  /** 402 挑战里的资源地址（默认 MCP 入口；REST 调用方传入自己的 URL）。 */
  resourceUrl?: string
  /**
   * Keel 托管 x402 gate（仅 REST 入口注入）。返回 null 表示该链/资产
   * 不在 Keel 支持范围，调用方回退到自研 txHash 轨。
   */
  paymentGate?: (
    quote: Actora402Quote,
    resourceUrl: string,
  ) => Promise<PaymentGateResult | null>
}

export type ToolHandler = (ctx: ToolCtx) => Promise<unknown>
