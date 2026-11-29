// ---------------------------------------------------------------------------
// Actora Gateway — Agent Indexer / contract ABIs & on-chain enums
// ---------------------------------------------------------------------------

export const IDENTITY_ABI = [
  'function tokenURI(uint256 tokenId) view returns (string)',
  'function ownerOf(uint256 tokenId) view returns (address)',
  'function getAgentOwner(uint256 agentId) view returns (address)',
  'function getAgentMetadata(uint256 agentId) view returns ((string,bytes)[] metadata)',
  'function totalAgents() view returns (uint256)',
  // ── canonical ERC-8004 标准（setAgentURI 系列，erc-8004/erc-8004-contracts）──
  // 仅在目标链部署的是标准注册表时可用；历史 / 早期 draft 注册表没有这些方法。
  'function getMetadata(uint256 agentId, string metadataKey) view returns (bytes)',
  'function setMetadata(uint256 agentId, string metadataKey, bytes metadataValue)',
  'function setAgentURI(uint256 agentId, string newURI)',
  'function getAgentWallet(uint256 agentId) view returns (address)',
  'function setAgentWallet(uint256 agentId, address newWallet, uint256 deadline, bytes signature)',
  'function unsetAgentWallet(uint256 agentId)',
  'function isAuthorizedOrOwner(address spender, uint256 agentId) view returns (bool)',
  'function getVersion() pure returns (string)',
  'event AgentRegistered(uint256 indexed agentId, address indexed creator, string tokenURI)',
  'event Transfer(address indexed from, address indexed to, uint256 indexed tokenId)',
  'event URIUpdated(uint256 indexed agentId, string newURI, address indexed updatedBy)',
  'event MetadataSet(uint256 indexed agentId, string indexed indexedMetadataKey, string metadataKey, bytes metadataValue)',
]

// ERC8004SubscriptionManager.SubscriptionPlan tuple:
// (planId, agentId, name, description, planType, token, subscriptionPrice,
//  usagePrice, billingPeriod, maxUsage, totalUsageLimit, isActive, createdAt,
//  platformFeePercentage)
export const PLAN_TUPLE = '((uint256,uint256,string,string,uint8,address,uint256,uint256,uint8,uint256,uint256,bool,uint256,uint256))'

export const SUBSCRIPTION_ABI = [
  `function getPlan(uint256 planId) view returns ${PLAN_TUPLE}`,
  'function identityRegistry() view returns (address)',
  'event PlanCreated(uint256 indexed planId, uint256 indexed agentId, string name, uint8 planType, address token, uint256 subscriptionPrice, uint256 usagePrice, uint8 billingPeriod, uint256 platformFeePercentage)',
  'event PlatformFeeUpdated(uint256 indexed agentId, uint256 oldFee, uint256 newFee, address indexed updatedBy, uint256 timestamp)',
]

// ERC8004SubscriptionManager.Subscription tuple:
// (subscriptionId, planId, agentId, subscriber, status, planType, startDate,
//  nextBillingDate, endDate, currentPeriodUsage, totalUsage, remainingUsage,
//  totalPaid, createdAt, lastPaymentDate, paymentToken)
export const SUBSCRIPTION_TUPLE = '((uint256,uint256,uint256,address,uint8,uint8,uint256,uint256,uint256,uint256,uint256,uint256,uint256,uint256,uint256,address))'

export const SUBSCRIPTION_DETAIL_ABI = [
  `function getSubscription(uint256 subscriptionId) view returns ${SUBSCRIPTION_TUPLE}`,
  `function getPlan(uint256 planId) view returns ${PLAN_TUPLE}`,
  'event SubscriptionCreated(uint256 indexed subscriptionId, uint256 indexed planId, uint256 indexed agentId, address subscriber, uint8 planType, uint256 startDate, uint256 nextBillingDate)',
  'event SubscriptionRenewed(uint256 indexed subscriptionId, uint256 indexed planId, address subscriber, uint256 amount, uint256 nextBillingDate)',
  'event SubscriptionCancelled(uint256 indexed subscriptionId, uint256 indexed planId, address subscriber, uint256 cancelledAt)',
]

/**
 * On-chain `SubscriptionStatus` (new contract) → legacy DB status vocabulary.
 * `chain_subscriptions.status` is consumed by stats SQL and subscription views
 * (1=active, 2=expired, 3=cancelled, 0=inactive), so the indexer normalizes:
 *   0 Active → 1 · 1 Cancelled → 3 · 2 Expired → 2 · 3 PaymentFailed → 0 · 4 Suspended → 0
 */
export const CHAIN_STATUS_TO_DB: Record<number, number> = { 0: 1, 1: 3, 2: 2, 3: 0, 4: 0 }

/** On-chain `BillingPeriod` enum → DB period name. */
export const BILLING_PERIOD_NAMES = ['day', 'week', 'month', 'quarter', 'year']
