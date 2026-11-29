// ---------------------------------------------------------------------------
// 下沉到 shared（P3-2a 序 3）：访问主体解析，纯逻辑、零 DB，仅依赖 lib/address。
// 原 services/agent-access.ts 的 resolveAccessSubject 逐字搬入；agent-access.ts
// 改为 re-export 壳（永久保留），供 G2 自有路由（agent-payload-keys /
// internal-agent-access）继续从旧路径取，不计跨域边。
// G3 路由（chat-tasks / agent-runs）在 2a 序 4 改为直接引本文件。
// ---------------------------------------------------------------------------

import { isEvmAddress } from '../lib/address'

/**
 * Resolve the access subject for a request.
 * B-end (partner) callers may proxy an end-user's subscription by sending
 * `X-End-User-Id: 0x<wallet>` (or body `endUserId`) — the gateway then
 * authorizes by that wallet's ownership/subscription instead of the partner
 * tenant's own (non-chain) `partner-...` address. Falls back to the tenant's
 * wallet address when the caller is not a partner or no valid end-user address
 * is supplied. Memory isolation still keys off the end-user id as-is.
 */
export function resolveAccessSubject(
  walletAddress: string,
  kind: string | undefined,
  endUserId?: string,
): string {
  if (kind === 'partner' && endUserId && isEvmAddress(endUserId)) {
    return endUserId.toLowerCase()
  }
  return walletAddress || 'unknown'
}
