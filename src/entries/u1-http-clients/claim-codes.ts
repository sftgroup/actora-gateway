// ---------------------------------------------------------------------------
// Actora U1 — G2 领取码远程 port（P6-1b）
// ---------------------------------------------------------------------------
// 按 ClaimCodesPort 契约经 /internal/v1/claim-codes 调用 G2 端点；仅在
// U1_REMOTE_CALLS=1 时由组合根绑定，默认仍走进程内 services/claim-codes。
// 失败语义与原实现对齐：依赖故障抛出（由调用方按原逻辑处理），
// consume 无可用码时返回 null（服务端以 { claim: null } 表达）。
// ---------------------------------------------------------------------------

import type {
  ClaimCodesPort,
  ConsumedClaimLike,
  CreateClaimLike,
} from '../../shared/contracts'
import { U1_ENDPOINTS } from './contracts'
import { callInternal } from './http'

interface CreateClaimResponse {
  code: string
  claimUrl: string
}

interface ConsumeResponse {
  claim: ConsumedClaimLike | null
}

export const claimCodesRemotePort: ClaimCodesPort = {
  createClaim: (input: CreateClaimLike) =>
    callInternal<CreateClaimResponse>(U1_ENDPOINTS.claimCodesCreate, {
      method: 'POST',
      body: input,
    }),
  consumeBySession: async (sessionId: string) => {
    const out = await callInternal<ConsumeResponse>(U1_ENDPOINTS.claimCodesConsumeSession, {
      method: 'POST',
      body: { sessionId },
    })
    return out.claim ?? null
  },
  consumeByCode: async (code: string) => {
    const out = await callInternal<ConsumeResponse>(U1_ENDPOINTS.claimCodesConsumeCode, {
      method: 'POST',
      body: { code },
    })
    return out.claim ?? null
  },
}
