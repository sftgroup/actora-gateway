// ---------------------------------------------------------------------------
// Actora Gateway — 免费额度自动发放（078）
// ---------------------------------------------------------------------------
// 开发者可在描述源里声明「新用户免费 N 次」：`agent_specs.card.freeQuota`（正整数）。
//
// 判定顺序（agent-authorization）：
//   ① 已有调用权 / owner / 订阅 → 放行
//   ② 未命中且声明了 freeQuota → 自动发一条 `free_quota` 授权（**每主体仅一次**）
//      → 重新判定 → 放行
//   ③ 仍未放行 → 按次付费（402）或 403
//
// 幂等：reference 固定为 `auto-free`，由 061 的
// `uq_entitlements_grant(chain, agent_id, subject, source, reference)` 保证只发一次；
// 额度用尽后不会再次自动发放（运营需显式调大 quota 或换 reference）。
// ---------------------------------------------------------------------------

import { getAgentSpec } from './agent-spec'
import { grantFreeQuotaOnce } from './entitlements'

/** 自动发放的固定凭证号（与运营手动发放的批次号区分）。 */
export const AUTO_FREE_QUOTA_REFERENCE = 'auto-free'

/** 读取 agent 声明的免费额度；未声明 / 非法 → null。 */
export async function declaredFreeQuota(chain: string, agentId: number): Promise<number | null> {
  const spec = await getAgentSpec(chain, agentId)
  const n = Number(spec?.card?.freeQuota)
  return Number.isInteger(n) && n > 0 ? n : null
}

/**
 * 首次访问时自动发放免费额度。
 * @returns true = 本次真的新发了额度（调用方可据此放行）。
 */
export async function tryAutoGrantFreeQuota(
  subject: string,
  agentId: number,
  chain: string,
): Promise<boolean> {
  const quota = await declaredFreeQuota(chain, agentId)
  if (quota === null) return false
  return grantFreeQuotaOnce({
    chain,
    agentId,
    subject,
    quota,
    reference: AUTO_FREE_QUOTA_REFERENCE,
    metadata: { auto: true },
  })
}
