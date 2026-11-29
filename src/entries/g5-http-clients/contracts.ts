// ---------------------------------------------------------------------------
// Actora G5 — 内部调用契约（→ G2 / G4）
// ---------------------------------------------------------------------------
// 路径单一事实源为 G1 注册表 shared/contracts/internal-endpoints.ts；本文件只做
// 「端点 id → 路径」映射与响应线格式类型。G5 跨域真读共 5 条（§2.3）：
//   G5 → G2（2）：subscriptionAccess（模块级）、claimCodes（P6-1b）
//   G5 → G4（3）：paymentsBridge（G-4）、paymentSettlements（G-5）、
//                 entitlement（receipts 反查 rail 时读 hasActive）
// 其余端口在 G5 进程内绑定（receipts / reputationChain / webhooks / agentReputation /
// fiatWebhook / tenantAlerts）。
// ---------------------------------------------------------------------------

import type { BindTenantPlanResultLite, SettlementLike } from '../../shared/contracts'
import { getInternalEndpoint } from '../../shared/contracts/internal-endpoints'

/** G2 模块级订阅访问端点（{ fn, args }，与 U3/G4 客户端一致）。 */
export const SUBSCRIPTION_ACCESS_PATH = '/internal/v1/subscription-access'

/** G5 实际调用的远端端点路径。 */
export const G5_ENDPOINTS = {
  claimCodesCreate: getInternalEndpoint('claimCodesCreate').path,
  claimCodesConsumeSession: getInternalEndpoint('claimCodesConsumeSession').path,
  claimCodesConsumeCode: getInternalEndpoint('claimCodesConsumeCode').path,
  entitlements: getInternalEndpoint('entitlements').path,
  entitlementConsume: getInternalEndpoint('payEntitlementConsume').path,
  bindTenantPlan: getInternalEndpoint('payBindTenantPlan').path,
  settlementGet: getInternalEndpoint('paySettlementGet').path,
} as const

/** POST /internal/v1/pay/settlement-get → { settlement|null }。 */
export interface SettlementGetResponse {
  settlement: SettlementLike | null
}

/** POST /internal/v1/pay/entitlement-consume → { consumed }（G1 信封 data）。 */
export interface EntitlementConsumeResponse {
  consumed: boolean
}

export type { BindTenantPlanResultLite }
