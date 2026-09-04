// ---------------------------------------------------------------------------
// AgentX Gateway — Agent 归属校验（公共）
// ---------------------------------------------------------------------------
// 用户侧（/api/v1/billing/agent-wallets）与 admin 侧（/api/v1/admin/agent-payers）
// 共用同一归属判定：agents.owner = 钱包地址（大小写不敏感）。
// ---------------------------------------------------------------------------

import { getPool } from '../lib/db'

/** agent 是否属于指定钱包（agents.owner = 钱包地址，大小写不敏感）。 */
export async function agentOwnedBy(agentId: number, walletAddress: string): Promise<boolean> {
  const { rows } = await getPool().query(
    `SELECT 1 FROM agents WHERE id = $1 AND LOWER(owner) = LOWER($2)`,
    [agentId, walletAddress]
  )
  return rows.length > 0
}
