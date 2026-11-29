// ---------------------------------------------------------------------------
// Actora G5 — 跨域远程端口适配（P6-2b 拆分）
// ---------------------------------------------------------------------------
// G5 进程（actora-g5 :3095）不再同进程调用 G2/G4 服务，改经 /internal/v1 远程
// 契约（peer 直连）。仅在 g5 组合根（entries/g5-app.ts）绑定；未拆分时 u2 仍绑
// 进程内实现。
//
// 失败语义：
//   · 订阅访问查询失败按「无权限」返回 false（与原实现一致，下一轮重试）；
//   · 其余写/读抛 U1RemoteError，由调用方按原本地函数语义处理。
// ---------------------------------------------------------------------------

import type {
  ClaimCodesPort,
  ConsumedClaimLike,
  CreateClaimLike,
  EntitlementPort,
  PaymentSettlementsPort,
  PaymentsBridgePort,
  SubscriptionAccessPort,
} from '../../shared/contracts'
import { callInternal } from '../u1-http-clients'
import { g2Base, g4Base, G5_CLIENT } from './config'
import {
  G5_ENDPOINTS,
  SUBSCRIPTION_ACCESS_PATH,
  type BindTenantPlanResultLite,
  type EntitlementConsumeResponse,
  type SettlementGetResponse,
} from './contracts'

// ── G5 → G2 ────────────────────────────────────────────────────────────────

/** 订阅访问判定（失败不缓存、按无权限返回，与原 services 行为一致）。 */
export const subscriptionAccessRemotePort: SubscriptionAccessPort = {
  hasSubscriptionAccess: async (subscriber, agentId, chain) => {
    try {
      const out = await callInternal<boolean>(SUBSCRIPTION_ACCESS_PATH, {
        method: 'POST',
        baseUrl: g2Base(),
        clientName: G5_CLIENT,
        body: { fn: 'hasSubscriptionAccess', args: { subscriber, agentId, chain } },
      })
      return out === true
    } catch {
      return false
    }
  },
}

interface CreateClaimResponse {
  code: string
  claimUrl: string
}

interface ConsumeResponse {
  claim: ConsumedClaimLike | null
}

/** P6-1b：领取码创建 / 核销（三种副作用均不可安全重试，注册表 idempotency=none）。 */
export const claimCodesRemotePort: ClaimCodesPort = {
  createClaim: (input: CreateClaimLike) =>
    callInternal<CreateClaimResponse>(G5_ENDPOINTS.claimCodesCreate, {
      method: 'POST',
      baseUrl: g2Base(),
      clientName: G5_CLIENT,
      body: input,
    }),
  consumeBySession: async (sessionId: string) => {
    const out = await callInternal<ConsumeResponse>(G5_ENDPOINTS.claimCodesConsumeSession, {
      method: 'POST',
      baseUrl: g2Base(),
      clientName: G5_CLIENT,
      body: { sessionId },
    })
    return out.claim ?? null
  },
  consumeByCode: async (code: string) => {
    const out = await callInternal<ConsumeResponse>(G5_ENDPOINTS.claimCodesConsumeCode, {
      method: 'POST',
      baseUrl: g2Base(),
      clientName: G5_CLIENT,
      body: { code },
    })
    return out.claim ?? null
  },
}

// ── G5 → G4 ────────────────────────────────────────────────────────────────

/** G-4：按支付 ref 绑定租户套餐。键由 G5 显式以 `bind-plan:<reference>` 传入。 */
export const paymentsBridgeRemotePort: PaymentsBridgePort = {
  bindTenantPlan: ({ subscriber, planId, reference }) =>
    callInternal<BindTenantPlanResultLite>(G5_ENDPOINTS.bindTenantPlan, {
      method: 'POST',
      baseUrl: g4Base(),
      clientName: G5_CLIENT,
      idempotencyKey: `bind-plan:${reference}`,
      body: { subscriber, planId, reference },
    }),
}

/** G-5：按 reference 读取结算单（未命中返回 null）。 */
export const paymentSettlementsRemotePort: PaymentSettlementsPort = {
  getSettlement: async (reference) => {
    const out = await callInternal<SettlementGetResponse>(G5_ENDPOINTS.settlementGet, {
      method: 'POST',
      baseUrl: g4Base(),
      clientName: G5_CLIENT,
      body: { reference },
    })
    return out.settlement ?? null
  },
}

/** 权益问答（G5 的 receipts 反查 rail 时读 hasActive；consume 供完整性）。 */
export const entitlementRemotePort: EntitlementPort = {
  hasActive: (subject, agentId, chain) =>
    callInternal<boolean>(G5_ENDPOINTS.entitlements, {
      method: 'POST',
      baseUrl: g4Base(),
      clientName: G5_CLIENT,
      body: { fn: 'hasActive', args: { subject, agentId, chain } },
    }),
  consume: (subject, agentId, chain, refId) => {
    if (refId) {
      return callInternal<EntitlementConsumeResponse>(G5_ENDPOINTS.entitlementConsume, {
        method: 'POST',
        baseUrl: g4Base(),
        clientName: G5_CLIENT,
        idempotencyKey: refId,
        body: { subject, agentId, chain, refId },
      }).then((out) => out.consumed)
    }
    return callInternal<boolean>(G5_ENDPOINTS.entitlements, {
      method: 'POST',
      baseUrl: g4Base(),
      clientName: G5_CLIENT,
      body: { fn: 'consume', args: { subject, agentId, chain } },
    })
  },
}
