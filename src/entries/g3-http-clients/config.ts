// ---------------------------------------------------------------------------
// Actora G3 — 远程调用基址（P6-2b 拆分）
// ---------------------------------------------------------------------------
// G3 自 U2（G3+G5）拆出为独立进程后，跨域端口改经 /internal/v1 远程契约调用
// 各 Owner 组（peer 直连，不经 GATEWAY_INTERNAL_URL）：
//   · G3 → G2（agentAccess / agentAuthorization）    config.g2ProxyUrl
//   · G3 → G4（计费 / 配额 / 权益 / A2A / Keel）       config.g4ProxyUrl
//   · G3 → G5（receipts / reputationChain）            config.g5ProxyUrl
// 基址复用 config.ts 的 g2/g4/g5ProxyUrl（P6-0 已登记），不新增环境变量。
// 内部令牌复用 u1-http-clients/config.ts 的 internalToken（同一 /internal/v1 信任边界）。
// ---------------------------------------------------------------------------

import { config } from '../../config'

/** G2 基址（:3091）。 */
export const g2Base = (): string => config.g2ProxyUrl
/** G4 基址（:3094）。 */
export const g4Base = (): string => config.g4ProxyUrl
/** G5 基址（:3095）。 */
export const g5Base = (): string => config.g5ProxyUrl

/** X-U1-Client 头标识，便于提供端区分调用来源。 */
export const G3_CLIENT = 'actora-g3'
