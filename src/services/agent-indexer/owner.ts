// ---------------------------------------------------------------------------
// Actora Gateway — Agent Indexer / on-chain owner reads
// ---------------------------------------------------------------------------

import { ethers } from 'ethers'
import { ZERO_ADDRESS } from '../../lib/constants'
import type { RegistryFlavor } from './chain'

/**
 * 读某个 agent 当前的 owner。
 *
 * **一律优先 ERC-721 `ownerOf`**：legacy 注册表的 `getAgentOwner` 是注册时的快照
 * （`contracts/legacy/src/IdentityRegistry.sol` 的 `_agentOwner[agentId]` 只在 `register`
 * 写一次，NFT 转手后不更新），拿它做增量同步会让 `agents.owner` 永远停在铸造时的首任
 * owner —— 也就是「agent 转手不回写」的根因。仅在目标合约没有 `ownerOf` 时才回退该视图。
 */
export async function readAgentOwnerOnChain(
  contract: ethers.Contract,
  agentId: number,
  flavor: RegistryFlavor,
): Promise<string | null> {
  const erc721 = (await contract.ownerOf(agentId).catch(() => null)) as string | null
  if (erc721 && erc721 !== ZERO_ADDRESS) return erc721
  if (flavor !== 'legacy') return null
  const legacy = (await contract.getAgentOwner(agentId).catch(() => null)) as string | null
  return legacy && legacy !== ZERO_ADDRESS ? legacy : null
}
