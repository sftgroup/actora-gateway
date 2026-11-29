// ---------------------------------------------------------------------------
// Actora Gateway — Shared helpers for platform/fiat order routes
// ---------------------------------------------------------------------------

import { getOrderTenantId } from '../../services/platform-orders'
import { findEmailByTenantId } from '../../services/walletless-identity'
import { claimCodesPort, type CreateClaimLike } from '../../shared/contracts'
import { log } from '../../services/chain-data-reader'

/**
 * 已核销邮箱订单的领取链接。
 * `sessionId` 传 intentId：同一订单重复调用只返回同一个领取页，不会产生多把 Key，
 * 因此公开 GET 轮询（地址自动到账）可以安全地补发链接。
 */
export async function claimUrlForPaidOrder(
  intentId: string,
  purpose: CreateClaimLike['purpose'],
  knownTenantId?: string | null,
): Promise<string | null> {
  const tenantId = knownTenantId ?? await getOrderTenantId(intentId, purpose === 'pack' ? 'pack' : 'plan')
  if (!tenantId) return null
  const email = await findEmailByTenantId(tenantId)
  if (!email) {
    log.warn(`${purpose} order paid but tenant has no email identity (tenant=${tenantId})`)
    return null
  }
  const claim = await claimCodesPort().createClaim({ tenantId, email, purpose, sessionId: intentId })
  return claim.claimUrl
}

export function purposeOfIntent(intentId: string): 'pack' | 'plan' {
  return intentId.startsWith('plan-') ? 'plan' : 'pack'
}
