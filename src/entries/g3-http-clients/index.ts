// ---------------------------------------------------------------------------
// Actora G3 — 跨域远程端口适配（P6-2b 拆分）
// ---------------------------------------------------------------------------
// G3 进程（actora-g3 :3092）不再同进程调用 G2/G4/G5 服务，改经 /internal/v1
// 远程契约（peer 直连）。仅在 g3 组合根（entries/g3-app.ts）绑定；未拆分时
// u2 仍绑定进程内实现。
//
// 端点与请求体与提供端一一对应（见 ./contracts.ts）：
//   · G3 → G2：/internal/v1/agent-access（{fn,args}）、/internal/v1/agent-authorization
//   · G3 → G4：credits/bill、quota/check、entitlements、pay/*、x402/keel-authorize
//   · G3 → G5：receipts/issue（A-1）、reputation/oracle-read（G-6）
//
// 失败语义按原进程内函数：
//   · A2A 扣费明细 / 声誉读取：宽松，异常降级空/ null（不拖垮主流程）；
//   · 回执签发：调用点多为 `void`（无 .catch），适配器内部吞异常返回 null；
//   · 其余写/判定：抛 U1RemoteError，由调用方按原本地函数语义处理（fail-closed）。
// ---------------------------------------------------------------------------

import { randomUUID, createHash } from 'node:crypto'
import type { Request } from 'express'
import type {
  A2APaymentLogPort,
  AgentAccessPort,
  AgentAuthorizationPort,
  AgentCallAuthorizationLite,
  DelegationAccessPort,
  EntitlementPort,
  KeelGateOutcomeLite,
  KeelGatePort,
  ReceiptsIssuePort,
  ReputationChainPort,
  TenantQuotaPort,
  TokenBillingPort,
  X402Quote,
} from '../../shared/contracts'
import { callInternal } from '../u1-http-clients'
import { g2Base, g4Base, g5Base, G3_CLIENT } from './config'
import {
  AGENT_ACCESS_PATH,
  G3_ENDPOINTS,
  type A2APaymentLogResponse,
  type DelegationResolveResponse,
  type EntitlementConsumeResponse,
  type OracleReadResponse,
  type ReceiptIssueResponse,
  type TenantQuotaCheckResponse,
} from './contracts'

// ── G3 → G2 ────────────────────────────────────────────────────────────────

/** 模块级准入端点（{ fn, args }，与 G4 客户端同口径）。 */
export const agentAccessRemotePort: AgentAccessPort = {
  canAccess: (subscriber, agentId, chain) =>
    callInternal<boolean>(AGENT_ACCESS_PATH, {
      method: 'POST',
      baseUrl: g2Base(),
      clientName: G3_CLIENT,
      body: { fn: 'canAccessAgent', args: { subscriber, agentId, chain } },
    }),
  resolve: (subscriber, agentId, chain) =>
    callInternal<{ chain: string; granted: boolean }>(AGENT_ACCESS_PATH, {
      method: 'POST',
      baseUrl: g2Base(),
      clientName: G3_CLIENT,
      body: { fn: 'resolveAgentAccess', args: { subscriber, agentId, chain } },
    }),
  filterAccessible: <T extends { id: number; owner?: string | null }>(
    subscriber: string,
    candidates: T[],
    chain?: string,
  ) =>
    callInternal<T[]>(AGENT_ACCESS_PATH, {
      method: 'POST',
      baseUrl: g2Base(),
      clientName: G3_CLIENT,
      body: { fn: 'filterAccessibleAgents', args: { subscriber, candidates, chain } },
    }),
}

/** P6-2 G-1：统一判权。allowPay:true 内含一次性付款要求，必须带 refId 作幂等键。 */
export const agentAuthorizationRemotePort: AgentAuthorizationPort = {
  authorize: (subject, agentId, opts) =>
    callInternal<AgentCallAuthorizationLite>(G3_ENDPOINTS.agentAuthorization, {
      method: 'POST',
      baseUrl: g2Base(),
      clientName: G3_CLIENT,
      ...(opts?.refId ? { idempotencyKey: opts.refId } : {}),
      body: { subject, agentId, opts },
    }),
}

// ── G3 → G4 ────────────────────────────────────────────────────────────────

export const tokenBillingRemotePort: TokenBillingPort = {
  billPlatformTokens: async (tenantId, tokens) => {
    await callInternal<{ ok: true }>(G3_ENDPOINTS.tokenBilling, {
      method: 'POST',
      baseUrl: g4Base(),
      clientName: G3_CLIENT,
      body: { tenantId, tokens },
    })
  },
}

export const tenantQuotaRemotePort: TenantQuotaPort = {
  check: async (tenantId, limits) => {
    const out = await callInternal<TenantQuotaCheckResponse>(G3_ENDPOINTS.tenantQuota, {
      method: 'POST',
      baseUrl: g4Base(),
      clientName: G3_CLIENT,
      body: { tenantId, limits },
    })
    return out.exceeded ?? null
  },
}

export const entitlementRemotePort: EntitlementPort = {
  hasActive: (subject, agentId, chain) =>
    callInternal<boolean>(G3_ENDPOINTS.entitlements, {
      method: 'POST',
      baseUrl: g4Base(),
      clientName: G3_CLIENT,
      body: { fn: 'hasActive', args: { subject, agentId, chain } },
    }),
  consume: (subject, agentId, chain, refId) => {
    // G-7：有 refId 走幂等台账端点（键 = refId/runId），否则走 fn 分发。
    if (refId) {
      return callInternal<EntitlementConsumeResponse>(G3_ENDPOINTS.entitlementConsume, {
        method: 'POST',
        baseUrl: g4Base(),
        clientName: G3_CLIENT,
        idempotencyKey: refId,
        body: { subject, agentId, chain, refId },
      }).then((out) => out.consumed)
    }
    return callInternal<boolean>(G3_ENDPOINTS.entitlements, {
      method: 'POST',
      baseUrl: g4Base(),
      clientName: G3_CLIENT,
      body: { fn: 'consume', args: { subject, agentId, chain } },
    })
  },
}

/** G-2：A2A 扣费明细回读。提供端已 fail-open，传输异常这里再降级空数组。 */
export const a2aPaymentLogRemotePort: A2APaymentLogPort = {
  loadPayments: async (taskId) => {
    try {
      const out = await callInternal<A2APaymentLogResponse>(G3_ENDPOINTS.a2aPaymentLog, {
        method: 'POST',
        baseUrl: g4Base(),
        clientName: G3_CLIENT,
        body: { taskId },
      })
      return out.payments ?? []
    } catch (err) {
      console.warn(`[actora-g3] a2a-payment-log failed (task=${taskId}): ${(err as Error).message}`)
      return []
    }
  },
}

/** G-3：A2A 委派访问编排（assert-top-level 拒绝由提供端 403 原样抛出）。 */
export const delegationAccessRemotePort: DelegationAccessPort = {
  resolvePayer: (client, agentId, refId) =>
    callInternal<DelegationResolveResponse>(G3_ENDPOINTS.delegationAccess, {
      method: 'POST',
      baseUrl: g4Base(),
      clientName: G3_CLIENT,
      body: { op: 'resolve-payer', client, agentId, refId },
    }),
  assertTopLevel: async (client, agentId, taskId) => {
    await callInternal<{ ok: true }>(G3_ENDPOINTS.delegationAccess, {
      method: 'POST',
      baseUrl: g4Base(),
      clientName: G3_CLIENT,
      body: { op: 'assert-top-level', client, agentId, taskId },
    })
  },
}

// Keel gate 远程适配：请求体与幂等键与 u3-http-clients/payments.ts 一致。
type WireQuote = Omit<X402Quote, 'amount'> & { amount: string }

function toWireQuote(quote: X402Quote): WireQuote {
  return { ...quote, amount: quote.amount.toString() }
}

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

/** 幂等键：优先入站 X-Request-Id，否则按稳定字段派生（不含 IP / 付款头）。 */
function keelAuthorizeKey(req: Request, quote: X402Quote, resourceUrl: string): string {
  const inbound = String(req.headers['x-request-id'] ?? '').trim()
  if (inbound) return `x402-keel:${inbound}`.slice(0, 200)
  const digest = createHash('sha256')
    .update([quote.agentId, quote.chain, quote.amount.toString(), resourceUrl].join('|'))
    .digest('hex')
    .slice(0, 32)
  return `x402-keel:${digest}`
}

export const keelGateRemotePort: KeelGatePort = {
  authorize: (req, quote, resourceUrl) => {
    const r = req as Request
    return callInternal<KeelGateOutcomeLite | null>(G3_ENDPOINTS.keelAuthorize, {
      method: 'POST',
      baseUrl: g4Base(),
      clientName: G3_CLIENT,
      idempotencyKey: keelAuthorizeKey(r, quote, resourceUrl),
      body: {
        quote: toWireQuote(quote),
        resourceUrl,
        request: { ip: r.ip, path: r.path, headers: forwardableHeaders(r) },
      },
    })
  },
}

// ── G3 → G5 ────────────────────────────────────────────────────────────────

/**
 * A-1：回执签发复用 /internal/v1/receipts/issue（executionId 派生幂等；提供端
 * 在 rail 缺省时反查 owner/entitlement/subscription）。调用点多为 `void`，
 * 适配器内部必须吞异常返回 null（禁止 unhandled rejection）。
 */
export const receiptsRemotePort: ReceiptsIssuePort = {
  issueRunReceipt: async (input) => {
    if (!input.subject || input.subject === 'unknown') return null
    // 自营 agent（负 ID）无链上 token，与实现侧一致记 chain='central'。
    const chain = input.agentId < 0 ? 'central' : input.chain
    const executionId =
      input.idempotencyKey && input.idempotencyKey.length > 0 ? input.idempotencyKey : randomUUID()
    try {
      const out = await callInternal<ReceiptIssueResponse>(G3_ENDPOINTS.receiptsIssue, {
        method: 'POST',
        baseUrl: g5Base(),
        clientName: G3_CLIENT,
        body: {
          executionId,
          chain,
          agentId: input.agentId,
          subject: input.subject,
          kind: 'run',
          status: input.status ?? 'ok',
          latencyMs: input.latencyMs ?? null,
          meta: input.meta,
        },
      })
      return out.receipt ?? null
    } catch (err) {
      console.warn(`[actora-g3] receipts.issueRunReceipt failed: ${(err as Error).message}`)
      return null
    }
  },
  issueA2ATaskReceipt: async (input) => {
    if (!input.subject || input.subject === 'unknown') return null
    const chain = input.chain ?? 'bsc'
    // 幂等：链上 taskId 派生稳定 executionId（worker 重跑不重复签发）。
    const executionId =
      input.taskId !== undefined ? `a2a:${chain}:${input.taskId}` : randomUUID()
    try {
      const out = await callInternal<ReceiptIssueResponse>(G3_ENDPOINTS.receiptsIssue, {
        method: 'POST',
        baseUrl: g5Base(),
        clientName: G3_CLIENT,
        body: {
          executionId,
          chain,
          agentId: input.agentId,
          subject: input.subject,
          kind: 'a2a',
          status: input.status ?? 'ok',
          latencyMs: input.latencyMs ?? null,
          meta: {
            ...(input.taskId !== undefined ? { taskId: input.taskId } : {}),
            ...(input.meta ?? {}),
          },
        },
      })
      return out.receipt ?? null
    } catch (err) {
      console.warn(`[actora-g3] receipts.issueA2ATaskReceipt failed: ${(err as Error).message}`)
      return null
    }
  },
}

/**
 * G-6：G3 仅真读 `readOracleReputation`（a2a/ranking）。其余 canonical 读取
 * 的消费方在 U3 进程内，G3 不建端点 → 未实现方法一律抛错（fail-closed）。
 */
export const reputationChainRemotePort: ReputationChainPort = {
  readOracleReputation: async (chain, agentId) => {
    try {
      const out = await callInternal<OracleReadResponse>(G3_ENDPOINTS.reputationOracleRead, {
        method: 'POST',
        baseUrl: g5Base(),
        clientName: G3_CLIENT,
        body: { chain, agentId },
      })
      if (!out.reputation) return null
      return {
        weight: BigInt(out.reputation.weight),
        settledCount: BigInt(out.reputation.settledCount),
      }
    } catch (err) {
      console.warn(`[actora-g3] reputation.oracle-read failed: ${(err as Error).message}`)
      return null
    }
  },
  oracleAddressFor: () => {
    throw new Error('ReputationChainPort.oracleAddressFor 不支持远程调用（fail-closed）')
  },
  reputationAddressFor: () => {
    throw new Error('ReputationChainPort.reputationAddressFor 不支持远程调用（fail-closed）')
  },
  readCanonicalClients: async () => {
    throw new Error('ReputationChainPort.readCanonicalClients 不支持远程调用（fail-closed）')
  },
  readCanonicalFeedback: async () => {
    throw new Error('ReputationChainPort.readCanonicalFeedback 不支持远程调用（fail-closed）')
  },
  readCanonicalLastIndex: async () => {
    throw new Error('ReputationChainPort.readCanonicalLastIndex 不支持远程调用（fail-closed）')
  },
  readCanonicalSummary: async () => {
    throw new Error('ReputationChainPort.readCanonicalSummary 不支持远程调用（fail-closed）')
  },
}
