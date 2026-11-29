// ---------------------------------------------------------------------------
// Actora Gateway — MCP executor chain helpers
// ---------------------------------------------------------------------------
// MCP tool chain domain, chain labels, contract reader and small formatting
// helpers shared by the tool handlers.
// ---------------------------------------------------------------------------

import { ethers } from 'ethers'
import { getProvider, normalizeChainIn } from '../../../../services/chain-config'
import type { ChainKey } from '../../../../services/chain-config'

/** MCP 工具声明的链参数域（mcp-tools.ts commonArgs：默认 bsc / 可选 ethereum、base）。 */
export const MCP_CHAINS: readonly ChainKey[] = ['bsc', 'ethereum', 'base']

/** 链参数 → 响应里的可读链名（sepolia 已不在 MCP 域名内）。 */
export const CHAIN_LABELS: Record<'bsc' | 'ethereum' | 'base', string> = {
  bsc: 'BSC',
  ethereum: 'Ethereum',
  base: 'Base',
}

/**
 * 归一化 MCP 链参数（#12）：省略 → bsc（工具 schema 声明的默认值）；
 * 传了但不在声明域内（含已下线的 sepolia）→ null，由 executeToolCall 显式返回错误——
 * 此前会静默当成默认链去读链上数据，调用方收到「另一个链」的结果却毫不知情。
 */
export function resolveMcpChain(args: Record<string, unknown>): ChainKey | null {
  return normalizeChainIn(args.chain, MCP_CHAINS, 'bsc')
}

// ── Cached Providers ───────────────────────────────────────────────────────
// 复用 chain-config 的进程内单例（每链一个），不要在此处 new。

export function getContract(chain: ChainKey, address: string, abi: string[]): ethers.Contract {
  return new ethers.Contract(address, abi, getProvider(chain))
}

// ── ABIs ────────────────────────────────────────────────────────────────────
// IdentityRegistry and SubscriptionManager reads are served by ChainDataReader
// (SDK-backed, see services/chain-data-reader.ts). Only the contracts the SDK
// does not wrap yet keep local ABI definitions here.
// 配置 / 端点不再读链（ConfigurationRegistry / MultiEndpointRegistry 无写入，
// 事实源是 DB 的 agent_specs / agent_endpoints）。

export const A2A_ABI = [
  'function getTask(uint256) view returns (uint256,uint256,string,string,string,uint256,address,uint256,uint256)',
  'function getUserTasks(address) view returns (uint256[])',
  'function getAgentCard(uint256) view returns (uint256,uint256,string,string,string,string[],string[],string,string,string,bool)',
]
// 官方 canonical ReputationRegistry 的读取走 services/reputation-chain.ts
// （getSummary / getClients / getLastIndex / readFeedback 的精确签名见
//  services/reputation-abi.ts，字段逐字核对自 ReputationRegistryUpgradeable.sol）。

// ── Helpers ─────────────────────────────────────────────────────────────────

export function formatBigInts(arr: bigint[]): number[] { return arr.map(Number) }
export function toObj(keys: string[], vals: any[]): Record<string, unknown> {
  const obj: Record<string, unknown> = {}
  for (let i = 0; i < keys.length; i++) {
    const v = vals[i]
    obj[keys[i]] = typeof v === 'bigint' ? (v > 2n ** 53n ? v.toString() : Number(v)) : v
  }
  return obj
}
