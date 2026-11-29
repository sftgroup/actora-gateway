// ---------------------------------------------------------------------------
// Actora G2 — 对 G4 的远程端口适配（P6-1c 拆分）
// ---------------------------------------------------------------------------
// G2 进程拆分后不再同进程调用 G4 服务，改经 /internal/v1 远程契约（peer 直连
// config.g4ProxyUrl）。仅在 U1_SPLIT=1（g2/g4 独立进程）时由组合根绑定；
// 未拆分时 u1 仍绑定进程内实现。
//
// 端点与请求体与 routes/internal-g4-bridge.ts 一一对应（G1 信封拆封在 http.ts）。
// 失败语义：依赖故障抛 U1RemoteError，由调用方按原本地函数语义处理。
// ---------------------------------------------------------------------------

import type {
  A2AAccessResultLite,
  AgentPayGatePort,
  EntitlementPort,
  FreeQuotaPort,
  PaymentAccessPort,
  SubscriptionQuotePort,
  SubscriptionAcceptLite,
  TenantPayeePort,
} from '../../shared/contracts'
import { getInternalEndpoint } from '../../shared/contracts/internal-endpoints'
import { config } from '../../config'
import { callInternal } from '../u1-http-clients'

const g4Base = (): string => config.g4ProxyUrl
const CLIENT = 'actora-g2'

export const entitlementRemotePort: EntitlementPort = {
  hasActive: (subject, agentId, chain) =>
    callInternal<boolean>(getInternalEndpoint('entitlements').path, {
      method: 'POST',
      baseUrl: g4Base(),
      clientName: CLIENT,
      body: { fn: 'hasActive', args: { subject, agentId, chain } },
    }),
  consume: (subject, agentId, chain, refId) =>
    callInternal<boolean>(getInternalEndpoint('entitlements').path, {
      method: 'POST',
      baseUrl: g4Base(),
      clientName: CLIENT,
      body: { fn: 'consume', args: { subject, agentId, chain, refId } },
    }),
}

/** P6-2 G-1 前置：G2 进程内 agent-authorization 的 allowPay 分支需回源 G4 判定。 */
export const agentPayGateRemotePort: AgentPayGatePort = {
  canAccessOrPay: (subscriber, agentId, opts) =>
    callInternal<A2AAccessResultLite>(getInternalEndpoint('paymentsAccessOrPay').path, {
      method: 'POST',
      baseUrl: g4Base(),
      clientName: CLIENT,
      body: { subscriber, agentId, opts },
    }),
}

export const freeQuotaRemotePort: FreeQuotaPort = {
  tryAutoGrant: (subject, agentId, chain) =>
    callInternal<boolean>(getInternalEndpoint('freeQuotaGrant').path, {
      method: 'POST',
      baseUrl: g4Base(),
      clientName: CLIENT,
      body: { subject, agentId, chain },
    }),
}

export const paymentAccessRemotePort: PaymentAccessPort = {
  resolveAccess: (subscriber, agentId, chain) =>
    callInternal<boolean>(getInternalEndpoint('paymentAccessResolve').path, {
      method: 'POST',
      baseUrl: g4Base(),
      clientName: CLIENT,
      body: { subscriber, agentId, chain },
    }),
}

export const tenantPayeeRemotePort: TenantPayeePort = {
  syncListingAmount: async (ownerWallet) => {
    await callInternal<null>(getInternalEndpoint('tenantPayeeSync').path, {
      method: 'POST',
      baseUrl: g4Base(),
      clientName: CLIENT,
      body: { ownerWallet },
    })
  },
}

export const subscriptionQuoteRemotePort: SubscriptionQuotePort = {
  accepts: (chain, cents) =>
    callInternal<SubscriptionAcceptLite[]>(getInternalEndpoint('subscriptionQuoteAccepts').path, {
      method: 'POST',
      baseUrl: g4Base(),
      clientName: CLIENT,
      body: { chain, cents },
    }),
}
