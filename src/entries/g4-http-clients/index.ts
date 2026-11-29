// ---------------------------------------------------------------------------
// Actora G4 — 对 G2 的远程端口适配（P6-1c 拆分）
// ---------------------------------------------------------------------------
// G4 进程拆分后不再同进程调用 G2 服务，改经 /internal/v1 远程契约（peer 直连
// config.g2ProxyUrl）。仅在 U1_SPLIT=1（g2/g4 独立进程）时由组合根绑定；
// 未拆分时 u1 仍绑定进程内实现。
//
// 端点与请求体与 G2 提供端一一对应：
//   · /internal/v1/agent-payee/payee         routes/internal-agent-payee.ts
//   · /internal/v1/claim-codes/*             routes/internal-claim-codes.ts
//   · /internal/v1/agent-access（模块级）     routes/internal-agent-access.ts
// 失败语义：依赖故障抛 U1RemoteError，由调用方按原本地函数语义处理。
// ---------------------------------------------------------------------------

import type {
  AgentAccessPort,
  AgentPayee,
  AgentPayeePort,
  ClaimCodesPort,
  ConsumedClaimLike,
  CreateClaimLike,
} from '../../shared/contracts'
import { getInternalEndpoint } from '../../shared/contracts/internal-endpoints'
import { config } from '../../config'
import { callInternal } from '../u1-http-clients'

const g2Base = (): string => config.g2ProxyUrl
const CLIENT = 'actora-g4'

/** 模块级准入端点（3 条之一；不在注册表内，路径与 G2 提供端一致）。 */
const AGENT_ACCESS_PATH = '/internal/v1/agent-access'

export const agentPayeeRemotePort: AgentPayeePort = {
  payee: (agentId, chain) =>
    callInternal<AgentPayee | null>(getInternalEndpoint('agentPayee').path, {
      method: 'POST',
      baseUrl: g2Base(),
      clientName: CLIENT,
      body: { agentId, chain },
    }),
}

interface CreateClaimResponse {
  code: string
  claimUrl: string
}

interface ConsumeResponse {
  claim: ConsumedClaimLike | null
}

export const claimCodesRemotePort: ClaimCodesPort = {
  createClaim: (input: CreateClaimLike) =>
    callInternal<CreateClaimResponse>(getInternalEndpoint('claimCodesCreate').path, {
      method: 'POST',
      baseUrl: g2Base(),
      clientName: CLIENT,
      body: input,
    }),
  consumeBySession: async (sessionId: string) => {
    const out = await callInternal<ConsumeResponse>(getInternalEndpoint('claimCodesConsumeSession').path, {
      method: 'POST',
      baseUrl: g2Base(),
      clientName: CLIENT,
      body: { sessionId },
    })
    return out.claim ?? null
  },
  consumeByCode: async (code: string) => {
    const out = await callInternal<ConsumeResponse>(getInternalEndpoint('claimCodesConsumeCode').path, {
      method: 'POST',
      baseUrl: g2Base(),
      clientName: CLIENT,
      body: { code },
    })
    return out.claim ?? null
  },
}

export const agentAccessRemotePort: AgentAccessPort = {
  canAccess: (subscriber, agentId, chain) =>
    callInternal<boolean>(AGENT_ACCESS_PATH, {
      method: 'POST',
      baseUrl: g2Base(),
      clientName: CLIENT,
      body: { fn: 'canAccessAgent', args: { subscriber, agentId, chain } },
    }),
  resolve: (subscriber, agentId, chain) =>
    callInternal<{ chain: string; granted: boolean }>(AGENT_ACCESS_PATH, {
      method: 'POST',
      baseUrl: g2Base(),
      clientName: CLIENT,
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
      clientName: CLIENT,
      body: { fn: 'filterAccessibleAgents', args: { subscriber, candidates, chain } },
    }),
}
