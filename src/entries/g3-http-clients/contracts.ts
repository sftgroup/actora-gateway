// ---------------------------------------------------------------------------
// Actora G3 — 内部调用契约（→ G2 / G4 / G5）
// ---------------------------------------------------------------------------
// 路径的单一事实源是 G1 注册表 shared/contracts/internal-endpoints.ts
// （与 docs/INTERNAL_API.md 一一对应）；本文件只做「端点 id → 路径」映射与
// 响应线格式的类型，禁止手抄路径。
//
// G3 真读跨域端口共 10 条（§2.3）：
//   G3 → G2（2）：agentAccess（模块级 /agent-access）、agentAuthorization
//   G3 → G4（6）：tokenBilling / tenantQuota / entitlement / a2aPaymentLog /
//                 delegationAccess / keelGate
//   G3 → G5（2）：receipts（A-1）、reputationChain（G-6，仅 readOracleReputation）
// 其余 16 条端口为 U2 占位或仅他组读者，G3 一律不建 remote（未绑定即 fail-closed）。
// ---------------------------------------------------------------------------

import type {
  A2APaymentLogEntry,
  ReceiptLite,
  SettlementLike,
} from '../../shared/contracts'
import { getInternalEndpoint } from '../../shared/contracts/internal-endpoints'

/** G2 模块级准入端点（不在注册表内，走 { fn, args } 分发，与 G4 客户端一致）。 */
export const AGENT_ACCESS_PATH = '/internal/v1/agent-access'

/** G3 实际调用的远端端点路径（键名与调用点语义对齐）。 */
export const G3_ENDPOINTS = {
  agentAuthorization: getInternalEndpoint('agentAuthorization').path,
  tokenBilling: getInternalEndpoint('runtimeBillTokens').path,
  tenantQuota: getInternalEndpoint('paymentsQuotaCheck').path,
  entitlements: getInternalEndpoint('entitlements').path,
  entitlementConsume: getInternalEndpoint('payEntitlementConsume').path,
  a2aPaymentLog: getInternalEndpoint('payA2aPaymentLog').path,
  delegationAccess: getInternalEndpoint('payA2aDelegationAccess').path,
  keelAuthorize: getInternalEndpoint('paymentsKeelAuthorize').path,
  receiptsIssue: getInternalEndpoint('receiptsIssue').path,
  reputationOracleRead: getInternalEndpoint('reputationOracleRead').path,
} as const

/** 远端端点数（G3 真读 10 条；模块级 agent-access 另计 3 个 fn 共用 1 条路径）。 */
export const G3_REMOTE_ENDPOINT_COUNT = Object.keys(G3_ENDPOINTS).length

// ── 响应线格式（提供端形状；G1 信封由 callInternal 拆封） ────────────────────

/** POST /internal/v1/pay/a2a-payment-log → { payments }（fail-open 空数组）。 */
export interface A2APaymentLogResponse {
  payments: A2APaymentLogEntry[]
}

/** POST /internal/v1/pay/settlement-get → { settlement|null }。 */
export interface SettlementGetResponse {
  settlement: SettlementLike | null
}

/** POST /internal/v1/receipts/issue → { executionId, receipt }。 */
export interface ReceiptIssueResponse {
  executionId: string
  receipt: ReceiptLite | null
}

/** POST /internal/v1/reputation/oracle-read → { chain, agentId, reputation|null }。 */
export interface OracleReadResponse {
  chain: string
  agentId: number
  reputation: { weight: string; settledCount: string } | null
}

/** POST /internal/v1/pay/entitlement-consume → { consumed }（G1 信封 data）。 */
export interface EntitlementConsumeResponse {
  consumed: boolean
}

/** POST /internal/v1/quota/check → { exceeded|null }。 */
export interface TenantQuotaCheckResponse {
  exceeded: {
    limitType: 'daily_quota' | 'monthly_quota'
    limit: number
    used: number
  } | null
}

/** POST /internal/v1/pay/a2a-delegation-access（op=resolve-payer）→ 裸 DTO。 */
export interface DelegationResolveResponse {
  payer: string
  allowed: boolean
  reason?: string
}
