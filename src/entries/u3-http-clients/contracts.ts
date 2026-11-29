// ---------------------------------------------------------------------------
// Actora U3 — 内部调用契约（G2/G3/G4/G5）
// ---------------------------------------------------------------------------
// 路径的单一事实源是 G1 注册表 `shared/contracts/internal-endpoints.ts`
// （与 docs/INTERNAL_API.md 的表格一一对应）。
// **计数口径（全仓统一，勿再写别的数字）**：
//   · 注册表共 39 条（G2×4 / G3×6 / G4×21 / G5×8）；
//   · U3 使用其中 16 条远端端点（U3_ENDPOINTS）+ 1 条直连 conversation-service
//     （CONVERSATION_RUN_PATH，不经主站中转）。
// 本文件只做两件事：
//   1) 把端点 id 映射成 U3 实际调用的路径；
//   2) 标注「已上线」与「待 Owner 组实现」两类，便于灰度前核对。
//
//   模块（16 个远端 + 1 个直连）  端点 id
//   ─────────────────────────  ─────────────────────────────────────────────
//   G2 identity-market
//     services/agent-access      identityListOwned / identityResolveAccess
//     services/free-agent        identityIsFree
//   G3 runtime
//     services/agent-llm         runtimeResolveLlm / runtimeDailyCap
//     services/agent-owner-llm   runtimeOwnerKey（hasDefaultLlmKey /
//                                resolveAgentOwnerLlmKey）
//     services/conversation-proxy runtimeConversation（直连 conversation-service）
//     services/usage             runtimeUsage
//     services/token-credits     runtimeBillTokens（归属 G4，/internal/v1/credits/bill）
//   G4 payments
//     services/subscription-access paymentsSubscriptionAccess
//     services/tenant-quota        paymentsQuotaLimits / paymentsQuotaCheck
//     services/agent-access-pay    paymentsAccessOrPay
//     services/agent-x402          paymentsX402Quote / paymentsX402Settle
//     services/keel-x402           paymentsKeelAuthorize
//   G5 trust
//     services/receipts            trustX402Receipt
//   ─────────────────────────  ─────────────────────────────────────────────
// 编译进产物、不建端点：
//   · shared chain-config / chain-data-reader（纯配置与只读链上读取）
//   · services/reputation-chain（只读链上读取，无写入）
//   · middleware/auth、routes/oauth（G1 鉴权，必须进程内执行）
// ---------------------------------------------------------------------------

import { getInternalEndpoint } from '../../shared/contracts/internal-endpoints'

/** 契约版本：端点形状变化时递增，便于主站/U3 双版本灰度对账。 */
export const U3_CONTRACT_VERSION = '2026-11-23'

/**
 * 已上线的模块级端点（`{ fn, args }` 入参 → `{ ok, data }` 返回）。
 * 由 `gateway/src/routes/internal-agent-access.ts` 提供，契约测试
 * `gateway/test/internal-agent-access.test.ts` 覆盖；注册表里对应的
 * 逐函数路径仍是 proposed，迁移完成前 U3 直接调这两个模块端点。
 */
const LIVE_MODULE_ENDPOINTS = {
  agentAccess: '/internal/v1/agent-access',
  freeAgent: '/internal/v1/free-agent',
  subscriptionAccess: '/internal/v1/subscription-access',
} as const

/** 其余端点按注册表的目标命名（/internal/v1/*）调用。 */
function contractPath(id: string): string {
  return getInternalEndpoint(id).path
}

export const U3_ENDPOINTS = {
  // G2 — identity-market（已上线：agent-access / free-agent）
  identityListOwned: LIVE_MODULE_ENDPOINTS.agentAccess,
  identityResolveAccess: LIVE_MODULE_ENDPOINTS.agentAccess,
  identityIsFree: LIVE_MODULE_ENDPOINTS.freeAgent,

  // G3 — runtime
  runtimeResolveLlm: contractPath('runtimeResolveLlm'),
  runtimeDailyCap: contractPath('runtimeDailyCap'),
  runtimeOwnerKey: contractPath('runtimeOwnerKey'),
  runtimeBillTokens: contractPath('runtimeBillTokens'),
  runtimeUsage: contractPath('runtimeUsage'),

  // G4 — payments（subscription-access 已上线）
  paymentsSubscriptionAccess: LIVE_MODULE_ENDPOINTS.subscriptionAccess,
  paymentsQuotaLimits: contractPath('paymentsQuotaLimits'),
  paymentsQuotaCheck: contractPath('paymentsQuotaCheck'),
  paymentsAccessOrPay: contractPath('paymentsAccessOrPay'),
  paymentsX402Quote: contractPath('paymentsX402Quote'),
  paymentsX402Settle: contractPath('paymentsX402Settle'),
  paymentsKeelAuthorize: contractPath('paymentsKeelAuthorize'),

  // G5 — trust
  trustX402Receipt: contractPath('trustX402Receipt'),
} as const

/** postJson 可调用的端点 id（16 条远端）。 */
export type U3EndpointId = keyof typeof U3_ENDPOINTS

/**
 * 第 17 条：对话流直连 conversation-service（G3 进程），不经主站中转。
 * 路径取注册表 `runtimeConversation.legacyPath`（/runs），不参与 U3_ENDPOINTS 计数。
 */
export const CONVERSATION_RUN_PATH = (() => {
  const spec = getInternalEndpoint('runtimeConversation')
  return spec.legacyPath ?? spec.path
})()

/** 远端端点数（16）——与注册表 39 条、直连 1 条共同构成统一口径。 */
export const U3_REMOTE_ENDPOINT_COUNT = Object.keys(U3_ENDPOINTS).length

/** 直连端点数（1：conversation-service /runs）。 */
export const U3_DIRECT_ENDPOINT_COUNT = 1
