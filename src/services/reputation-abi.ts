// ---------------------------------------------------------------------------
// Actora Gateway — 官方 ERC-8004 canonical ReputationRegistry ABI
// ---------------------------------------------------------------------------
// 以 contracts/src/erc8004-canonical/ReputationRegistryUpgradeable.sol（v2.0.0）
// 为唯一事实源，字段/返回顺序逐字核对：
//   - giveFeedback(agentId, value:int128, valueDecimals:uint8, tag1, tag2,
//                  endpoint, feedbackURI, feedbackHash)
//   - revokeFeedback(agentId, feedbackIndex:uint64)
//   - getSummary(agentId, clientAddresses:address[], tag1, tag2)
//       view returns (count:uint64, summaryValue:int128, summaryValueDecimals:uint8)
//       ⚠️ clientAddresses 为空会 revert("clientAddresses required")。
//   - getClients(agentId) view returns (address[])
//   - getLastIndex(agentId, clientAddress) view returns (uint64)
//   - readFeedback(agentId, clientAddress, feedbackIndex)
//       view returns (value:int128, valueDecimals:uint8, tag1:string, tag2:string, isRevoked:bool)
//   - NewFeedback 事件的 indexedTag1 是 indexed string（日志里只有 keccak 哈希），
//     可读标签取未索引的 tag1 字段。
//   - FeedbackRevoked(agentId indexed, clientAddress indexed, feedbackIndex indexed)
// ---------------------------------------------------------------------------

import { parseAbi } from 'viem'

/** 官方 canonical ReputationRegistry —— BSC / Ethereum / Base 三链同址。 */
export const CANONICAL_REPUTATION_REGISTRY = '0x8004BAa17C55a88189AE136b182e5fdA19dE9b63' as const

export const CANONICAL_REPUTATION_ABI = parseAbi([
  'function giveFeedback(uint256 agentId, int128 value, uint8 valueDecimals, string tag1, string tag2, string endpoint, string feedbackURI, bytes32 feedbackHash)',
  'function revokeFeedback(uint256 agentId, uint64 feedbackIndex)',
  'function getSummary(uint256 agentId, address[] clientAddresses, string tag1, string tag2) view returns (uint64 count, int128 summaryValue, uint8 summaryValueDecimals)',
  'function getClients(uint256 agentId) view returns (address[])',
  'function getLastIndex(uint256 agentId, address clientAddress) view returns (uint64)',
  'function readFeedback(uint256 agentId, address clientAddress, uint64 feedbackIndex) view returns (int128 value, uint8 valueDecimals, string tag1, string tag2, bool isRevoked)',
  'event NewFeedback(uint256 indexed agentId, address indexed clientAddress, uint64 feedbackIndex, int128 value, uint8 valueDecimals, string indexed indexedTag1, string tag1, string tag2, string endpoint, string feedbackURI, bytes32 feedbackHash)',
  'event FeedbackRevoked(uint256 indexed agentId, address indexed clientAddress, uint64 indexed feedbackIndex)',
])
