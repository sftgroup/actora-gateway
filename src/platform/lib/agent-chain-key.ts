// ---------------------------------------------------------------------------
// Actora Gateway — 共享内核：Agent 链标识（G1，ownership.md §4）
// ---------------------------------------------------------------------------
// 纯函数 / 常量，无 IO。供 G2 路由与发现器、G4 支付路径共用，
// 不再从 services/agent-chain 导入（消除「只 import 纯函数」的跨域边）。
// 定义与迁移前 services/agent-chain.ts L13-25 一字不差（R3：只增不改语义）。
// ---------------------------------------------------------------------------

/** P2 只处理三条生产链（sepolia 测试网不进候选池 / 市场）。 */
export type AgentChainKey = 'bsc' | 'ethereum' | 'base'

export const AGENT_CHAIN_KEYS: readonly AgentChainKey[] = ['bsc', 'ethereum', 'base']

/** 链名归一化：非 bsc/ethereum/base 一律 null（调用方必须拒绝）。 */
export function parseAgentChain(value: unknown): AgentChainKey | null {
  const raw = String(value ?? '').trim().toLowerCase()
  return (AGENT_CHAIN_KEYS as readonly string[]).includes(raw) ? (raw as AgentChainKey) : null
}
