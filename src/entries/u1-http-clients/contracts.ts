// ---------------------------------------------------------------------------
// Actora U1 — 内部调用契约（G2/G4 → 其它单元）
// ---------------------------------------------------------------------------
// 路径的单一事实源是 G1 注册表 `shared/contracts/internal-endpoints.ts`
// （与 docs/INTERNAL_API.md 的表格一一对应）。
// **计数口径（全仓统一）**：注册表共 42 条（G2×7 / G3×6 / G4×21 / G5×8）。
//
// P4-1：U1（G2+G4）作为“被调用方”，提供 /internal/v1/tenant/* 内部端点
// （routes/internal-tenant.ts）。
// P6-1b（2026-11-29）：U1 内 G4 对 G2 领取码的依赖改经 /internal/v1/claim-codes
// 远程契约（U1_ENDPOINTS 3 条，http.ts 的 callInternal 按 path 调）；默认
// U1_REMOTE_CALLS=0 仍走进程内 claimCodesPort，零运行时变更。
// ---------------------------------------------------------------------------

import { getInternalEndpoint } from '../../shared/contracts/internal-endpoints'

/** 契约版本：端点形状变化时递增，便于主站/U1 双版本灰度对账。 */
export const U1_CONTRACT_VERSION = '2026-11-29'

/** 领取码远程端点（P6-1b）：按注册表取目标命名路径。 */
export const U1_ENDPOINTS = {
  claimCodesCreate: getInternalEndpoint('claimCodesCreate').path,
  claimCodesConsumeSession: getInternalEndpoint('claimCodesConsumeSession').path,
  claimCodesConsumeCode: getInternalEndpoint('claimCodesConsumeCode').path,
} as const

/** callInternal 可接受的端点 id。 */
export type U1EndpointId = keyof typeof U1_ENDPOINTS

/** 远端端点数（3）——与注册表 48 条共同构成统一口径。 */
export const U1_REMOTE_ENDPOINT_COUNT = Object.keys(U1_ENDPOINTS).length
