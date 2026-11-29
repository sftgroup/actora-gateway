// ---------------------------------------------------------------------------
// Actora Gateway — G4 本域 agent_specs 只读副本（迁移 111）
// ---------------------------------------------------------------------------
// `rm_agent_specs` 是 G2 `agent_specs` 的同库触发器副本（唯一写入口是源表上的
// trg_agent_specs_rm_sync）。G4 只读消费，**不回源** `agent_specs`：
// 副本缺失即视为未声明（fail-closed），避免双轨读。
// ---------------------------------------------------------------------------

import { getPool } from '../lib/db'
import { log } from './chain-data-reader'

export interface SpecCardRow {
  card: Record<string, unknown>
  specVersion: string
}

/** 读副本里的 card 快照；无行 / 读失败 → null（不回源）。 */
export async function getSpecCardForQuota(
  chain: string,
  agentId: number,
): Promise<SpecCardRow | null> {
  try {
    const { rows } = await getPool().query(
      `SELECT card, spec_version FROM rm_agent_specs WHERE chain = $1 AND agent_id = $2 LIMIT 1`,
      [chain, agentId],
    )
    const row = rows[0]
    if (!row) return null
    return {
      card: (row.card ?? {}) as Record<string, unknown>,
      specVersion: row.spec_version ?? '1.0',
    }
  } catch (err) {
    log.warn(
      `getSpecCardForQuota failed (agent=${agentId} chain=${chain}): ${(err as Error).message}`,
    )
    return null
  }
}
