// ---------------------------------------------------------------------------
// Actora Gateway — Agent Indexer (reads chain → stores in PostgreSQL)
// ---------------------------------------------------------------------------
// Syncs agent metadata from IdentityRegistry (ERC-721) into the agents table.
// Handles: IPFS CIDs, base64 data URIs, and malformed tokenURIs.
// Also exposes syncAgentId() for event-driven incremental sync.
//
// 本文件只做 re-export：实现按职责拆分在同目录的模块里。
// ---------------------------------------------------------------------------

export { extractMetadata, parseSkillsAttribute } from './attributes'
export type { ParsedSkillsAttribute } from './attributes'
export { readAgentOwnerOnChain } from './owner'
export { syncAgentsForChain, syncAgents, syncAgentId, syncClaimedAgent, removeAgent } from './agents'
export { reconcileAgentOwners, reconcileAllAgentOwners } from './reconcile'
export { nextSpanOnLimitError } from './logs'
export {
  startAgentSyncWatchers,
  startPlanSyncWatchers,
  startSubscriptionSyncWatchers,
  stopSyncPollers,
} from './watchers'
export { syncPlanHistory } from './plans'
export { syncSubscriptionHistory } from './subscriptions'
