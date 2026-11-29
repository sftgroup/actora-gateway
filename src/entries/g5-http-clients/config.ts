// ---------------------------------------------------------------------------
// Actora G5 — 远程调用基址（P6-2b 拆分）
// ---------------------------------------------------------------------------
// G5 自 U2（G3+G5）拆出为独立进程后，跨域端口改经 /internal/v1 远程契约调用：
//   · G5 → G2（subscriptionAccess / claimCodes）   config.g2ProxyUrl
//   · G5 → G4（paymentsBridge / paymentSettlements / entitlement）config.g4ProxyUrl
// 其余端口（receipts / reputationChain / webhooks / agentReputation / fiatWebhook /
// tenantAlerts）仍绑 G5 进程内实现。
// 基址复用 config.ts 的 g2/g4ProxyUrl；内部令牌复用 u1-http-clients 的 internalToken。
// ---------------------------------------------------------------------------

import { config } from '../../config'

/** G2 基址（:3091）。 */
export const g2Base = (): string => config.g2ProxyUrl
/** G4 基址（:3094）。 */
export const g4Base = (): string => config.g4ProxyUrl

/** X-U1-Client 头标识，便于提供端区分调用来源。 */
export const G5_CLIENT = 'actora-g5'
