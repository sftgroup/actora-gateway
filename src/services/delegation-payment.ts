// ---------------------------------------------------------------------------
// Actora Gateway — A2A 委派访问编排（R19.7）
// ---------------------------------------------------------------------------
// 2026-11-08：按次自动代扣（session key）随 AA 下线。委派口径收敛为：
//   · 拥有 / 订阅 → 放行；
//   · 未订阅 → 任务失败（明确提示需订阅），不再挂起 awaiting_payment。
// ---------------------------------------------------------------------------

import { config } from '../config'
import { canAccessAgentOrPay, type A2AAccessResult } from './agent-access-pay'
import { a2aTaskRef } from './a2a-pay-log'
import type { DelegationAccessPort } from '../shared/contracts'

export interface ResolvedDelegationPayer {
  /** 扣费主体（始终是任务客户端地址）。 */
  payer: string
  /** 访问判定。 */
  access: A2AAccessResult
}

/**
 * 委派访问编排：拥有/订阅 → 放行；否则返回未放行结果（调用方直接失败）。
 */
export async function resolveDelegationPayer(
  taskClientAddress: string,
  targetAgentId: number,
  _refId: string,
): Promise<ResolvedDelegationPayer> {
  const access = await canAccessAgentOrPay(taskClientAddress, targetAgentId, {
    chain: config.perCallChain,
  })
  return { payer: taskClientAddress, access }
}

/**
 * 顶层 on-chain 任务门禁：与子委派共用同一判定。
 * - 拥有/订阅 → 返回放行；
 * - 未订阅 → 抛错（任务失败，不再挂起）。
 */
export async function assertTopLevelTaskAccess(
  clientAddress: string,
  agentId: number,
  taskId: number,
): Promise<void> {
  const { access } = await resolveDelegationPayer(clientAddress, agentId, a2aTaskRef(taskId))
  if (access.allowed) return
  throw new Error(`No access to Agent #${agentId}: ${access.reason ?? 'not owned/subscribed'}`)
}

/** P3-2c：G3 → G4 端口薄绑定；resolvePayer 把 { payer, access } 拍平为 { payer, allowed, reason }，assertTopLevel 直连。 */
export const delegationAccessPort: DelegationAccessPort = {
  resolvePayer: async (client, agentId, refId) => {
    const { payer, access } = await resolveDelegationPayer(client, agentId, refId)
    return { payer, allowed: access.allowed, reason: access.reason }
  },
  assertTopLevel: assertTopLevelTaskAccess,
}
