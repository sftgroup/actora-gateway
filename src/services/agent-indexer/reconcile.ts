// ---------------------------------------------------------------------------
// Actora Gateway — Agent Indexer / owner reconciliation
// ---------------------------------------------------------------------------

import { ethers } from 'ethers'
import { getPool } from '../../lib/db'
import { CHAINS, MARKET_CHAINS, type ChainKey } from '../chain-config'
import { updateIndexedAgentOwner } from '../../domains/identity-market/services/agent-store'
import { DEFAULT_CHAIN, chainConfigured, chainProvider, detectFlavor } from './chain'
import { IDENTITY_ABI } from './abi'
import { readAgentOwnerOnChain } from './owner'

/**
 * 用链上 `ownerOf` 校正 `agents` 表里已有行的 owner。
 *
 * 事件监听只覆盖「进程在线 + 白名单内 + DB 能读到」的 Transfer，以下场景仍会滞后：
 *   · 停机 / 滚动重启窗口内发生的转移（游标续扫能补，但历史缺口无法保证）；
 *   · canonical 链上不在 `CANONICAL_AGENT_WHITELIST` 的 id（事件与全量同步都会跳过）；
 *   · DB 行的 id 在链上已不存在（`ownerOf` revert 被吞成「同步 0 条」）。
 * 因此每次启动（以及 `POST /api/v1/agents-sync`）额外做一次按行对账，成本 = 行数 × 1 次 `ownerOf`。
 *
 * 只改 `owner`：`payout_address` 仍等于旧 owner（默认值）时跟随，自定义收款地址不动。
 */
export async function reconcileAgentOwners(chain: ChainKey = DEFAULT_CHAIN): Promise<{ checked: number; fixed: number }> {
  if (!chainConfigured(chain)) return { checked: 0, fixed: 0 }
  const contract = new ethers.Contract(CHAINS[chain].identityRegistry, IDENTITY_ABI, chainProvider(chain))
  const flavor = await detectFlavor(chain, contract)

  const { rows } = await getPool().query<{ id: number; owner: string | null }>(
    `SELECT id, owner FROM agents WHERE chain = $1`,
    [chain]
  )

  let fixed = 0
  for (const row of rows) {
    const agentId = Number(row.id)
    const onChain = await readAgentOwnerOnChain(contract, agentId, flavor)
    if (!onChain || onChain.toLowerCase() === String(row.owner ?? '').toLowerCase()) continue

    const fixedCount = await updateIndexedAgentOwner(chain, agentId, row.owner, onChain)
    fixed += fixedCount
    console.log(`[agent-indexer] owner reconciled #${agentId} on ${chain}: ${row.owner} → ${onChain}`)
  }
  return { checked: rows.length, fixed }
}

/** 对全部市场链做 owner 对账。 */
export async function reconcileAllAgentOwners(): Promise<{ checked: number; fixed: number }> {
  let checked = 0
  let fixed = 0
  for (const chain of MARKET_CHAINS) {
    const r = await reconcileAgentOwners(chain).catch((err) => {
      console.error(`[agent-indexer] owner reconcile failed [${chain}]:`, (err as Error).message)
      return { checked: 0, fixed: 0 }
    })
    checked += r.checked
    fixed += r.fixed
  }
  return { checked, fixed }
}
