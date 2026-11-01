// ---------------------------------------------------------------------------
// Actora Gateway — Configuration
// ---------------------------------------------------------------------------

import dotenv from 'dotenv'
import { ZERO_ADDRESS } from './lib/constants'
dotenv.config()

/**
 * 按链前缀读取 AA 栈（`AA_<PREFIX>_*`）。
 * 四项全非空才算该链「具备 AA 能力」——判定见 lib/aa-relay 的 aaStackFor /
 * aaChainSupported。留空的链一律拒绝自动续订，绝不回退到其他链。
 * 2026-10-23：Keel v1 已不使用旧 session module，`AA_<CHAIN>_SESSION_MODULE` 退役。
 */
function aaStackFromEnv(prefix: string) {
  return {
    entryPoint: process.env[`AA_${prefix}_ENTRYPOINT_V07`] || '',
    kernelFactory: process.env[`AA_${prefix}_FACTORY`] || '',
    kernelImplementation: process.env[`AA_${prefix}_IMPLEMENTATION`] || '',
    ecdsaValidator: process.env[`AA_${prefix}_ECDSA_VALIDATOR`] || '',
  }
}

/**
 * 解析 canonical 身份白名单：`bsc:382297,382298;base:1123065`。
 *
 * canonical IdentityRegistry 是跨项目共享单例（BSC 已有 38 万+ agent），无法全量枚举；
 * 索引器只处理白名单内的 id。留空 = 该链不做 canonical 索引（拒绝全量扫描）。
 */
function parseAgentWhitelist(raw: string): Record<string, number[]> {
  const out: Record<string, number[]> = {}
  for (const part of raw.split(';')) {
    const [chain, ids] = part.split(':')
    if (!chain || !ids) continue
    const list = ids
      .split(',')
      .map((x) => parseInt(x.trim(), 10))
      .filter((n) => Number.isSafeInteger(n) && n >= 0)
    if (list.length > 0) out[chain.trim().toLowerCase()] = list
  }
  return out
}

export const config = {
  port: parseInt(process.env.PORT || '3090', 10),
  // 监听地址：生产设为 127.0.0.1，只允许本机 nginx / conversation-service 访问，
  // 公网入口统一走 nginx 443。
  host: process.env.HOST || '0.0.0.0',
  nodeEnv: process.env.NODE_ENV || 'development',

  databaseUrl: process.env.DATABASE_URL || 'postgresql://localhost:5432/actora_gateway',
  redisUrl: process.env.REDIS_URL || 'redis://localhost:6379',

  jwtSecret: process.env.JWT_SECRET || 'dev-secret-change-me',
  masterEncryptionKey: process.env.MASTER_ENCRYPTION_KEY || '',

  // 平台托管 payload 私钥的主密钥（KEK）：每个 Agent 的托管私钥都用它经
  // AES-256-GCM 封装后落库（见 db/migrations/039_agent_payload_keys.sql）。
  // 留空 → 托管密钥能力禁用（发放/导出端点返回 503），已有密文仍可解封。
  payloadKeyKek: process.env.PAYLOAD_KEY_KEK || '',
  // 当前 KEK 版本号（写进新密文的 kekId）。轮换流程：把现用密钥挪到
  // PAYLOAD_KEY_KEK_PREVIOUS，PAYLOAD_KEY_KEK 换新值，并把此版本号递增。
  payloadKeyKekId: process.env.PAYLOAD_KEY_KEK_ID || 'v1',
  // 已退役主密钥（JSON：{"v1":"旧密钥"}），仅用于解封历史密文，绝不用于新加密。
  payloadKeyKekPrevious: process.env.PAYLOAD_KEY_KEK_PREVIOUS || '',

  sessionTtlSec: parseInt(process.env.SESSION_TTL_SEC || '86400', 10),

  // 平台 LLM 默认模型——BYOK / 平台 key 未显式指定 model 时的统一兜底
  // （chat.ts / a2a-worker.ts / admin 平台 key 默认列表共用，避免分散硬编码）。
  defaultModel: process.env.DEFAULT_MODEL || 'deepseek-chat',

  // MCP / On-chain read — Sepolia（测试网只读）/ BSC（生产默认）
  // Sepolia
  rpcUrl: process.env.RPC_URL || 'https://ethereum-sepolia-rpc.publicnode.com',
  chainId: parseInt(process.env.CHAIN_ID || '11155111', 10),

  identityRegistry: process.env.IDENTITY_REGISTRY || '0xe94ad380d3F8d08a7590eda0C84f354a93F96e5F',

  // Agent indexer batching (number of IDs per RPC batch during full sync)
  agentsIndexBatchSize: parseInt(process.env.AGENTS_INDEX_BATCH_SIZE || '10', 10),

  // Full-sync fallback interval (seconds) — keeps the agents table consistent
  // even if the Transfer event watcher misses blocks. 0 disables the timer.
  agentsSyncIntervalSec: parseInt(process.env.AGENTS_SYNC_INTERVAL_SEC || '120', 10),

  // Block number to start scanning PlanCreated history from on boot
  // (0 = scan from genesis; set to the SubscriptionManager deploy block to save RPC)
  plansSyncFromBlock: parseInt(process.env.PLANS_SYNC_FROM_BLOCK || '0', 10),

  // Block number to start scanning Subscribed history from on boot
  // (0 = scan from genesis; set to the SubscriptionManager deploy block to save RPC)
  subscriptionsSyncFromBlock: parseInt(process.env.SUBSCRIPTIONS_SYNC_FROM_BLOCK || '0', 10),

  // Block number to start scanning IdentityRegistry history from on boot.
  // canonical ERC-8004 注册表没有全量视图，按 owner / 最大 ID 读取需由
  // Registered / Transfer 日志派生 —— 设为 IdentityRegistry 部署块可显著省 RPC。
  identitySyncFromBlock: parseInt(process.env.IDENTITY_SYNC_FROM_BLOCK || '0', 10),

  subscriptionManager: process.env.SUBSCRIPTION_MANAGER || '0xC15fE80b9d800abb72121F353a6ae6d6E9077E63',

  // Conversation Service (agent dialogue microservice)
  conversationServiceUrl: process.env.CONVERSATION_SERVICE_URL || 'http://localhost:8100',
  conversationServiceToken: process.env.CONVERSATION_SERVICE_TOKEN || 'change-me-in-production',

  // IPFS gateway used to resolve ipfs:// tokenURIs (agent metadata / skills).
  ipfsGateway: process.env.IPFS_GATEWAY || 'https://ipfs.io',

  // Off-chain orchestration: shared token used by the Conversation Service to
  // call gateway internal endpoints (list/check) for sub-agent delegation.
  orchestrateToken: process.env.ORCHESTRATE_TOKEN || '',

  // Public-facing Gateway URL — recorded on auto-approved developer integrations
  // so callers know which ACTORA_GATEWAY_URL to configure.
  publicGatewayUrl: process.env.PUBLIC_GATEWAY_URL || `http://127.0.0.1:${process.env.PORT || '3090'}`,

  a2aProtocol: process.env.A2A_PROTOCOL || '0x309C7447d89f3087A9924BB686d88df020F7e9cB',

  reputationRegistry: process.env.REPUTATION_REGISTRY || '0xeb6B410ea71b8d9dA0c96f6A91d35027CE143DC9',

  // ConfigurationRegistry / MultiEndpointRegistry 默认不再部署（见
  // contracts/script/DeployCanonicalExtensions.s.sol 的 DEPLOY_CONFIG / DEPLOY_ENDPOINTS）。
  // 默认零地址 = 该能力未启用；不得回退到旧版（legacy）合约地址，否则会读到陈旧数据。
  configurationRegistry: process.env.CONFIGURATION_REGISTRY || ZERO_ADDRESS,

  multiEndpoint: process.env.MULTI_ENDPOINT || ZERO_ADDRESS,

  // BSC Mainnet (chain 56) — Agent 市场开通（2026-09-17 部署 DeployBsc.s.sol）
  rpcUrlBsc: process.env.RPC_URL_BSC || 'https://bsc-rpc.publicnode.com',
  chainIdBsc: parseInt(process.env.CHAIN_ID_BSC || '56', 10),
  // 付费层 2026-10-24 换代（新 SM/A2A 由 DeployCanonicalExtensions 部署，绑定 legacy identity）
  plansSyncFromBlockBsc: parseInt(process.env.PLANS_SYNC_FROM_BLOCK_BSC || '129441669', 10),
  subscriptionsSyncFromBlockBsc: parseInt(process.env.SUBSCRIPTIONS_SYNC_FROM_BLOCK_BSC || '129441669', 10),
  // 身份层 2026-10-24 迁移：切 ERC-8004 canonical 单例（旧 0xeF96 仅作只读存档）
  identitySyncFromBlockBsc: parseInt(process.env.IDENTITY_SYNC_FROM_BLOCK_BSC || '129441669', 10),
  identityRegistryBsc: process.env.IDENTITY_REGISTRY_BSC || '0x8004A169FB4a3325136EB29fA0ceB6D2e539a432',
  subscriptionManagerBsc: process.env.SUBSCRIPTION_MANAGER_BSC || '0x5a36150C5865B4dA16218724a1c5668561E4d981',
  a2aProtocolBsc: process.env.A2A_PROTOCOL_BSC || '0x97cad48D250C00A394449A5E613773e82b20089D',
  reputationRegistryBsc: process.env.REPUTATION_REGISTRY_BSC || '0x8004BAa17C55a88189AE136b182e5fdA19dE9b63',
  configurationRegistryBsc: process.env.CONFIGURATION_REGISTRY_BSC || ZERO_ADDRESS,
  multiEndpointBsc: process.env.MULTI_ENDPOINT_BSC || ZERO_ADDRESS,

  // ── Ethereum Mainnet / Base — 合约已部署（真实地址由 env 注入）──
  // chainConfigured() 会跳过未配置链（地址缺省为 ZERO_ADDRESS 时不启动 watcher）。
  // 未注入地址时该链不启用；填入真实地址 + 同步起始块，重启网关即开通。
  rpcUrlEthereum: process.env.RPC_URL_ETHEREUM || 'https://ethereum-rpc.publicnode.com',
  chainIdEthereum: parseInt(process.env.CHAIN_ID_ETHEREUM || '1', 10),
  plansSyncFromBlockEthereum: parseInt(process.env.PLANS_SYNC_FROM_BLOCK_ETHEREUM || '26259798', 10),
  subscriptionsSyncFromBlockEthereum: parseInt(process.env.SUBSCRIPTIONS_SYNC_FROM_BLOCK_ETHEREUM || '26259798', 10),
  identitySyncFromBlockEthereum: parseInt(process.env.IDENTITY_SYNC_FROM_BLOCK_ETHEREUM || '26259798', 10),
  identityRegistryEthereum: process.env.IDENTITY_REGISTRY_ETHEREUM || '0x8004A169FB4a3325136EB29fA0ceB6D2e539a432',
  subscriptionManagerEthereum: process.env.SUBSCRIPTION_MANAGER_ETHEREUM || '0xF3D14ac4D51BC4B7354838af3137248476D540BD',
  a2aProtocolEthereum: process.env.A2A_PROTOCOL_ETHEREUM || '0x5a36150C5865B4dA16218724a1c5668561E4d981',
  reputationRegistryEthereum: process.env.REPUTATION_REGISTRY_ETHEREUM || '0x8004BAa17C55a88189AE136b182e5fdA19dE9b63',
  configurationRegistryEthereum: process.env.CONFIGURATION_REGISTRY_ETHEREUM || ZERO_ADDRESS,
  multiEndpointEthereum: process.env.MULTI_ENDPOINT_ETHEREUM || ZERO_ADDRESS,
  rpcUrlBase: process.env.RPC_URL_BASE || 'https://base-rpc.publicnode.com',
  chainIdBase: parseInt(process.env.CHAIN_ID_BASE || '8453', 10),
  plansSyncFromBlockBase: parseInt(process.env.PLANS_SYNC_FROM_BLOCK_BASE || '53011518', 10),
  subscriptionsSyncFromBlockBase: parseInt(process.env.SUBSCRIPTIONS_SYNC_FROM_BLOCK_BASE || '53011518', 10),
  identitySyncFromBlockBase: parseInt(process.env.IDENTITY_SYNC_FROM_BLOCK_BASE || '53011518', 10),
  identityRegistryBase: process.env.IDENTITY_REGISTRY_BASE || '0x8004A169FB4a3325136EB29fA0ceB6D2e539a432',
  subscriptionManagerBase: process.env.SUBSCRIPTION_MANAGER_BASE || '0x41A42cDe1bd7AA39a9beB3745Ae08f50e8656B36',
  a2aProtocolBase: process.env.A2A_PROTOCOL_BASE || '0x88cce24854505e2d3DC8625a0Bf27Cca10f901C1',
  reputationRegistryBase: process.env.REPUTATION_REGISTRY_BASE || '0x8004BAa17C55a88189AE136b182e5fdA19dE9b63',
  configurationRegistryBase: process.env.CONFIGURATION_REGISTRY_BASE || ZERO_ADDRESS,
  multiEndpointBase: process.env.MULTI_ENDPOINT_BASE || ZERO_ADDRESS,

  // ── ERC-8004 官方 canonical 单例（BSC / ETH / Base 三链同址）─────────────
  // 身份层唯一来源；扩展合约（Oracle / Validation / Settlement）以它为构造依赖。
  canonicalIdentityRegistry:
    process.env.CANONICAL_IDENTITY_REGISTRY || '0x8004A169FB4a3325136EB29fA0ceB6D2e539a432',
  /** canonical 身份索引白名单（`bsc:1,2;base:3`）；空 = 该链不再索引，禁止全量扫描。 */
  canonicalAgentWhitelist: parseAgentWhitelist(process.env.CANONICAL_AGENT_WHITELIST || ''),
  canonicalReputationRegistry:
    process.env.CANONICAL_REPUTATION_REGISTRY || '0x8004BAa17C55a88189AE136b182e5fdA19dE9b63',

  // ── canonical ReputationRegistry 索引起始块（0 = 从最新块起，避免全量回溯）──
  reputationSyncFromBlockBsc: parseInt(process.env.REPUTATION_SYNC_FROM_BLOCK_BSC || '0', 10),
  reputationSyncFromBlockEthereum: parseInt(process.env.REPUTATION_SYNC_FROM_BLOCK_ETHEREUM || '0', 10),
  reputationSyncFromBlockBase: parseInt(process.env.REPUTATION_SYNC_FROM_BLOCK_BASE || '0', 10),

  // ── PaymentReputationOracle（P4：B2 运营闭环；空 = 该链未部署）─────────────
  paymentReputationOracleAddress: process.env.PAYMENT_REPUTATION_ORACLE || '',
  paymentReputationOracleBsc: process.env.PAYMENT_REPUTATION_ORACLE_BSC || '',
  paymentReputationOracleEthereum: process.env.PAYMENT_REPUTATION_ORACLE_ETHEREUM || '',
  paymentReputationOracleBase: process.env.PAYMENT_REPUTATION_ORACLE_BASE || '',

  // ── PaymentReputationOracleV2（ERC-1271 验签 + 免签名订阅结算；空 = 未部署）──
  // 配置后读/写路径优先走 V2（ABI 为 V1 超集）；清空即回滚到 V1。
  paymentReputationOracleV2Bsc: process.env.PAYMENT_REPUTATION_ORACLE_V2_BSC || '',
  paymentReputationOracleV2Ethereum: process.env.PAYMENT_REPUTATION_ORACLE_V2_ETHEREUM || '',
  paymentReputationOracleV2Base: process.env.PAYMENT_REPUTATION_ORACLE_V2_BASE || '',

  // ── ValidationRegistry（P5：三链自部署 verbatim；空 = 未部署）─────────────
  validationRegistryAddress: process.env.VALIDATION_REGISTRY || '',
  validationRegistryBsc: process.env.VALIDATION_REGISTRY_BSC || '',
  validationRegistryEthereum: process.env.VALIDATION_REGISTRY_ETHEREUM || '',
  validationRegistryBase: process.env.VALIDATION_REGISTRY_BASE || '',

  // ── SettlementRegistry（WS9；逐链地址，回退单地址 SETTLEMENT_REGISTRY_ADDRESS）──
  settlementRegistryBsc: process.env.SETTLEMENT_REGISTRY_BSC || process.env.SETTLEMENT_REGISTRY_ADDRESS || '',
  settlementRegistryEthereum:
    process.env.SETTLEMENT_REGISTRY_ETHEREUM || process.env.SETTLEMENT_REGISTRY_ADDRESS || '',
  settlementRegistryBase: process.env.SETTLEMENT_REGISTRY_BASE || process.env.SETTLEMENT_REGISTRY_ADDRESS || '',

  // ── WS3: Chain RPC (:9130) 下沉入口 ──────────────────────────────────────
  // 设置后覆盖各链默认公共节点（读/写/AA 全走该入口）。
  //   - CHAIN_RPC_URL：统一入口，URL 可含 `{chain}` 占位（单网关服务多链时替换为链名）；
  //   - CHAIN_RPC_URL_<CHAIN>：按链覆盖，优先级最高。
  // 全部留空 = 现状（公共节点）—— 即时回滚开关（改 env 重启即切回）。
  // 解析见 services/chain-config.ts 的 rpcUrlFor()。
  chainRpcUrl: process.env.CHAIN_RPC_URL || '',
  chainRpcUrlSepolia: process.env.CHAIN_RPC_URL_SEPOLIA || '',
  chainRpcUrlBsc: process.env.CHAIN_RPC_URL_BSC || '',
  chainRpcUrlEthereum: process.env.CHAIN_RPC_URL_ETHEREUM || '',
  chainRpcUrlBase: process.env.CHAIN_RPC_URL_BASE || '',

  // ── Keel Chain RPC 鉴权（2026-10-22）─────────────────────────────────────
  // Keel B 端 chain-rpc 只认 `Authorization: Bearer sk_wallet_*`（X-API-Key / X-Service-Key 会 401）。
  //   - CHAIN_RPC_KEY：统一 key；CHAIN_RPC_KEY_<CHAIN> 按链覆盖（优先级更高）。
  // 仅当该链 RPC 走 CHAIN_RPC_URL* 下沉入口时才随请求发送；走公共节点时**不发送**，
  // 避免把 key 泄露给第三方节点。解析见 services/chain-config.ts 的 rpcHeadersFor()。
  chainRpcKey: process.env.CHAIN_RPC_KEY || '',
  chainRpcKeySepolia: process.env.CHAIN_RPC_KEY_SEPOLIA || '',
  chainRpcKeyBsc: process.env.CHAIN_RPC_KEY_BSC || '',
  chainRpcKeyEthereum: process.env.CHAIN_RPC_KEY_ETHEREUM || '',
  chainRpcKeyBase: process.env.CHAIN_RPC_KEY_BASE || '',

  // ── 公开只读 RPC 代理（POST /rpc/:chain）────────────────────────────────
  // 前端 / App 不带 key，经网关转发。按链限流：Keel 的 ETH/Base 上游目前只有
  // publicnode 60 rpm 可用，网关留出余量给 indexer；BSC 有多个 Infura 槽位，可放宽。
  publicRpcLimitBsc: parseInt(process.env.PUBLIC_RPC_LIMIT_BSC || '200', 10),
  publicRpcLimitEthereum: parseInt(process.env.PUBLIC_RPC_LIMIT_ETHEREUM || '40', 10),
  publicRpcLimitBase: parseInt(process.env.PUBLIC_RPC_LIMIT_BASE || '40', 10),
  publicRpcLimitSepolia: parseInt(process.env.PUBLIC_RPC_LIMIT_SEPOLIA || '60', 10),

  // ── Fiat subscriptions (A1 / 法币订阅) ───────────────────────────────────
  // 2026-11-01：Stripe rail 已在本仓重新接回（services/stripe.ts），三条 env：
  //   STRIPE_SECRET_KEY     创建 Checkout Session（缺失 → 前端法币入口置灰）
  //   STRIPE_WEBHOOK_SECRET 验签（缺失 → POST /payments/webhook 返回 503）
  //   STRIPE_API_BASE       默认 https://api.stripe.com/v1（测试可指向 mock）
  stripeSecretKey: process.env.STRIPE_SECRET_KEY || '',
  stripeWebhookSecret: process.env.STRIPE_WEBHOOK_SECRET || '',
  stripeApiBase: (process.env.STRIPE_API_BASE || 'https://api.stripe.com/v1').replace(/\/$/, ''),
  // 历史收益换算（usdToWei）；中心化 Agent 的计划价无链上原生币，法币定价时用它兜底。
  fiatTokenUsdPrice: parseFloat(process.env.FIAT_TOKEN_USD_PRICE || '1'),

  // ── Fiat payout settlement（平台代收 → 链上代付）──────────────────────────
  // 默认关闭：只有 PAYOUT_ENABLED=true 才会真正签名发交易（避免误触发资金转移）。
  payoutEnabled: process.env.PAYOUT_ENABLED === 'true',
  // 平台出金热钱包私钥（只用于向发布者转原生币；与 AA_DEPLOYER_PRIVATE_KEY 分离）。
  payoutPrivateKey: process.env.PAYOUT_PRIVATE_KEY || '',
  // 换算口径：美分 → 原生币 wei = (cents / 100) / usdPrice × 1e18。
  // 必须逐链配置真实价格；未配置（0）的链**拒绝结算**（宁可不发，不可发错量）。
  payoutNativeUsdPriceBsc: parseFloat(process.env.PAYOUT_USD_PRICE_BSC || '0'),
  payoutNativeUsdPriceEthereum: parseFloat(process.env.PAYOUT_USD_PRICE_ETHEREUM || '0'),
  payoutNativeUsdPriceBase: parseFloat(process.env.PAYOUT_USD_PRICE_BASE || '0'),
  // 单次结算下限（美分，默认 $5，避免 dust 出金）与上限（美分，0 = 不限制）。
  payoutMinCents: parseInt(process.env.PAYOUT_MIN_CENTS || '500', 10),
  payoutMaxCents: parseInt(process.env.PAYOUT_MAX_CENTS || '0', 10),

  // ── x402 pay-per-request (A2) ────────────────────────────────────────────
  // Enabled when X402_ENABLED=true; pay-to wallet receives native-token
  // micropayments; verify endpoints record receipts only (no balance ledger).
  x402Enabled: process.env.X402_ENABLED === 'true',
  x402PayTo: process.env.X402_PAY_TO || '',
  x402PriceWei: process.env.X402_PRICE_WEI || '5000000000000000', // 0.005 native（2026-10-22 口径 #6）
  x402Chain: process.env.X402_CHAIN || 'bsc',
  // P6.1 三链收款人/单价/单笔上限（逐链显式声明；**非缺省链缺配 → 409**）。
  // PAY_TO / PRICE_WEI 必须成组：只配一半视为该链未开通（不静默回退顶层值）。
  x402PayToBsc: process.env.X402_BSC_PAY_TO || '',
  x402PriceWeiBsc: process.env.X402_BSC_PRICE_WEI || '',
  x402MaxAmountWeiBsc: process.env.X402_BSC_MAX_AMOUNT_WEI || '',
  x402PayToEthereum: process.env.X402_ETHEREUM_PAY_TO || '',
  x402PriceWeiEthereum: process.env.X402_ETHEREUM_PRICE_WEI || '',
  x402MaxAmountWeiEthereum: process.env.X402_ETHEREUM_MAX_AMOUNT_WEI || '',
  x402PayToBase: process.env.X402_BASE_PAY_TO || '',
  x402PriceWeiBase: process.env.X402_BASE_PRICE_WEI || '',
  x402MaxAmountWeiBase: process.env.X402_BASE_MAX_AMOUNT_WEI || '',
  // 逐链 escrow 金库（多链）。**键名对齐 infraX 口径 `X402_<CHAIN>_ESCROW_ADDRESS`**
  // （infraX 回执 §4.2；旧写法 `X402_ESCROW_ADDRESS_<CHAIN>` 已废弃，勿再使用 ——
  // 该地址必须与 payments 引擎做 `tx.to == escrow` 判定时用的地址**同值**）。
  // 未配置的链不能用 x402 escrow 轨道（判定见 services/x402 的 escrowFor）。
  // sepolia 沿用历史键 `X402_ESCROW_ADDRESS`（测试网单金库，保持旧行为）。
  x402EscrowAddressSepolia: process.env.X402_ESCROW_ADDRESS || '',
  x402EscrowAddressBsc: process.env.X402_BSC_ESCROW_ADDRESS || '',
  x402EscrowAddressEthereum: process.env.X402_ETHEREUM_ESCROW_ADDRESS || '',
  x402EscrowAddressBase: process.env.X402_BASE_ESCROW_ADDRESS || '',

  // ── WS9 结算承诺中继（Option A：SettlementRegistry）───────────────────────
  // 默认关闭。开启后把 PC-4 `getSettlement(reference)` 的记录写入链上
  // SettlementRegistry，供 PaymentReputationOracle 在非 ERC-8183 轨道上核验。
  // writer 地址须先由 Oracle 部署脚本 `SETTLEMENT_WRITER` 授权。
  settlementCommitEnabled: process.env.SETTLEMENT_COMMIT_ENABLED === 'true',
  settlementRegistryAddress: process.env.SETTLEMENT_REGISTRY_ADDRESS || '',
  settlementWriterPrivateKey: process.env.SETTLEMENT_WRITER_PRIVATE_KEY || '',
  settlementCommitChain: process.env.SETTLEMENT_COMMIT_CHAIN || 'bsc',

  // ── 按次付费结算链（session key）──────────────────────────────────────────
  // infraX session-key 引擎已下线，配置项随之移除；授权 / 撤销统一走 Keel v1
  // （spend-policy 端点 + owner 两阶段 revoke）。此处只保留结算链选择。
  sessionKeyChain: process.env.SESSION_KEY_CHAIN || 'bsc',
  /** 生产链 ID。 */
  sessionKeyChainId: Number(process.env.SESSION_KEY_CHAIN_ID || 56),

  // ── P6.2 花费策略（WS8）──────────────────────────────────────────────────
  // 开启后在 A2A 委派自动代付前强制校验用户花费策略（超限拒绝 / 超额进审批队列）。
  // 默认关，保持既有「无策略即放行」行为。策略与 caveat 映射见 services/spend-policy.ts。
  spendPolicyEnabled: process.env.SPEND_POLICY_ENABLED === 'true',

  // ── Stablecoin accept/verify (P3, x402 rail) ─────────────────────────────
  // When configured, the x402 v2 challenge also advertises an `exact` accept
  // paid in the token; verification scans the token's Transfer event.
  stablecoinEnabled: process.env.STABLECOIN_ENABLED === 'true',
  stablecoinAsset: process.env.STABLECOIN_ASSET || '',
  /** 显式覆盖稳定币精度；缺省按结算链取 Keel 内置值（BSC 的 Binance-Peg USDC = 18，ETH/Base = 6）。 */
  stablecoinDecimals: process.env.STABLECOIN_DECIMALS ? parseInt(process.env.STABLECOIN_DECIMALS, 10) : undefined,
  stablecoinPriceWei: process.env.STABLECOIN_PRICE_WEI || '1000000',
  stablecoinDomainName: process.env.STABLECOIN_DOMAIN_NAME || '',
  stablecoinPermit2: process.env.STABLECOIN_PERMIT2 || '',

  // ── Period scheme (P4, x402 rail) ────────────────────────────────────────
  // One authorization funds n periods; each period boundary charges without
  // re-signing (payment_authorizations).
  periodEnabled: process.env.PERIOD_ENABLED === 'true',
  periodPriceWei: process.env.PERIOD_PRICE_WEI || '2000000000000000',
  periodMaxPeriods: parseInt(process.env.PERIOD_MAX_PERIODS || '12', 10),

  // ── MPP payment channels（已退役）────────────────────────────────────────
  // payments 0.3.0 移除 MPP rail；这些键仅保留给历史部署脚本兼容，代码不再读取。

  // ── ERC-4337 auto-renew（t9）─────────────────────────────────────────────
  // 自动续订 = 用户 EOA 一次授权（Kernel v3 智能账户 + session key）后，服务端
  // 在订阅到期前用 session key 签发 UserOp 调 subscribe(planId) 续订，用户自付
  // gas（智能账户需预存原生币）。依赖 Keel 托管的 AA 广播（标准 Bundler RPC）；
  // AA_AUTO_RENEW_ENABLED=true 且 AA_RELAY_URL/AA_RELAY_API_KEY（标准模式还需
  // AA_BUNDLER_API_KEY）配置后能力启用。
  aaAutoRenewEnabled: process.env.AA_AUTO_RENEW_ENABLED === 'true',
  aaRelayUrl: process.env.AA_RELAY_URL || '',
  aaRelayApiKey: process.env.AA_RELAY_API_KEY || '',
  aaRelayChain: process.env.AA_RELAY_CHAIN || 'bsc',
  // AA 广播通道（Keel 2026-10-20）：
  //   standard = 标准 ERC-4337 Bundler RPC（POST {AA_BUNDLER_URL}/v1/bundler/{chain}，
  //              Authorization: Bearer sk_wallet_*；余额不足为 HTTP 200 + error.data.httpStatus=402）
  //   legacy   = 私有 /v1/wallet/session/userops（X-API-Key，402 可退避重试）
  aaBundlerMode: (process.env.AA_BUNDLER_MODE || 'standard') as 'standard' | 'legacy',
  aaBundlerUrl: process.env.AA_BUNDLER_URL || 'https://keel.codes',
  aaBundlerApiKey: process.env.AA_BUNDLER_API_KEY || '',
  // gas 代付：true = 走 KeelTokenPaymaster（稳定币扣 gas，账户无需预存原生币）；
  // false = 智能账户自付（EP deposit / native）。默认 false —— 需账户先对
  // paymaster 完成稳定币授信后才可开启，否则每笔都会在 postOp 失败。
  aaTokenPaymaster: process.env.AA_TOKEN_PAYMASTER === 'true',
  // 结算币种（缺省用 SDK 内置的该链 USDC；BSC 为 18 位 Binance-Peg USDC）
  aaTokenPaymasterToken: process.env.AA_TOKEN_PAYMASTER_TOKEN || '',
  // 多链 AA 栈（EntryPoint v0.7 + Kernel v3 三件套）。只有**配齐**的链才允许
  // 自动续订：地址为空 → 该链不可用（明确 422，绝不回退到其他链，否则会在
  // 错误的链上发 UserOp）。BSC / Ethereum / Base 均走缺省 0.3.1。
  aaStackBsc: aaStackFromEnv('BSC'),
  aaStackEthereum: aaStackFromEnv('ETHEREUM'),
  aaStackBase: aaStackFromEnv('BASE'),
  // 扫描间隔 / 续订窗口（到期前 24h 内触发）/ 会话授权时长 / 单会话最大续订次数
  aaAutoRenewIntervalSec: parseInt(process.env.AA_AUTO_RENEW_INTERVAL_SEC || '3600', 10),
  aaAutoRenewWindowSec: parseInt(process.env.AA_AUTO_RENEW_WINDOW_SEC || '86400', 10),
  aaAutoRenewSessionDays: parseInt(process.env.AA_AUTO_RENEW_SESSION_DAYS || '730', 10),
  aaAutoRenewMaxCount: parseInt(process.env.AA_AUTO_RENEW_MAX_COUNT || '366', 10),
  // 失败护栏：续订失败累计超过上限自动暂停（充值后 resume 恢复）；可选告警 webhook
  aaRenewMaxFailCount: parseInt(process.env.AA_RENEW_MAX_FAIL_COUNT || '3', 10),
  aaAlertWebhookUrl: process.env.AA_ALERT_WEBHOOK_URL || '',
  // 资金巡检（e4 余额不足主动告警）：到期前 AA_ALERT_AHEAD_SEC 秒进入提前告警窗口，
  // 资金不足时向 webhook 告警；同一登记两次告警最小间隔 AA_ALERT_MIN_INTERVAL_SEC。
  aaAlertAheadSec: parseInt(process.env.AA_ALERT_AHEAD_SEC || '259200', 10), // 3 天
  aaAlertMinIntervalSec: parseInt(process.env.AA_ALERT_MIN_INTERVAL_SEC || '86400', 10), // 1 天
  // escrow 计费对账（e5）：事件同步每轮最大区块跨度（防单次 getLogs 超 RPC 上限）
  aaEscrowReconcileIntervalSec: parseInt(process.env.AA_ESCROW_RECONCILE_INTERVAL_SEC || '3600', 10),
  aaEscrowSyncBlockSpan: parseInt(process.env.AA_ESCROW_SYNC_BLOCK_SPAN || '5000', 10),
  // 对账健全性容差：净扣费 < 期望×下限 → 漏计费告警；> 期望×上限 → 重复/多扣告警
  aaEscrowReconcileMinRatio: parseFloat(process.env.AA_ESCROW_RECONCILE_MIN_RATIO || '0.5'),
  aaEscrowReconcileMaxRatio: parseFloat(process.env.AA_ESCROW_RECONCILE_MAX_RATIO || '3'),
  // 智能账户资金：native 余额付订阅费（execute value）+ EntryPoint deposit 付 UserOp gas。
  // 续订前逐项预检；余额不足挂起为 awaiting_gas。
  // 逐链 AA 服务费金库（relay A-10 计费）。**键名对齐 infraX 口径 `ESCROW_<CHAIN>_ADDRESS`**
  // （infraX 回执 §4.3；旧写法 `AA_RELAY_ESCROW_<CHAIN>` 已废弃）。
  aaRelayEscrowBsc: process.env.ESCROW_BSC_ADDRESS || '',
  aaRelayEscrowEthereum: process.env.ESCROW_ETHEREUM_ADDRESS || '',
  aaRelayEscrowBase: process.env.ESCROW_BASE_ADDRESS || '',
  aaRelayServiceFeeWei: process.env.AA_RELAY_SERVICE_FEE_WEI || '2460000000000000',
  // 逐链预检阈值（留空 → 回退上面的全局值）。必须能按链覆盖：全局值来自旧链实测，
  // 直接套到 ETH 主网会低估 gas。
  // 口径：取该链 PER_TX_LIMIT（BSC 0.1 / ETH 0.2 / BASE 0.01）；AA-MC-6 已按 reply2 §4.3 关单。
  aaRelayServiceFeeBscWei: process.env.AA_RELAY_SERVICE_FEE_BSC_WEI || '',
  aaRelayServiceFeeEthereumWei: process.env.AA_RELAY_SERVICE_FEE_ETHEREUM_WEI || '',
  aaRelayServiceFeeBaseWei: process.env.AA_RELAY_SERVICE_FEE_BASE_WEI || '',
  // ETH 主网触顶护栏（infraX reply2 §3.7）：relay 预扣 = 固定费 + 预估 gas×maxFeePerGas，
  // gas ≥ ~14 gwei 时即触 escrow 的 perTx 0.05 ETH → 402。逐链收敛 maxFeePerGas（单位 gwei，
  // 留空 = 不设上限），把预扣压回限额内；代价是 gas 高涨期 UserOp 可能不被打包，
  // 由下面的 402 退避重试兜底。取值建议留余量（如 12 = 单次预扣 ~0.04 ETH 以内）。
  aaMaxFeePerGasGweiBsc: process.env.AA_MAX_FEE_PER_GAS_BSC_GWEI || '',
  aaMaxFeePerGasGweiEthereum: process.env.AA_MAX_FEE_PER_GAS_ETHEREUM_GWEI || '',
  aaMaxFeePerGasGweiBase: process.env.AA_MAX_FEE_PER_GAS_BASE_GWEI || '',
  // relay 402（预扣失败且**未广播**，幂等安全）的退避重试：次数 + 首次退避秒数
  // （指数 1×→2×→4×）。退避后 relay 按当时 gas 重算预扣，回落即可通过。
  aaRelay402Retries: parseInt(process.env.AA_RELAY_402_RETRIES || '2', 10),
  aaRelay402BackoffSec: parseInt(process.env.AA_RELAY_402_BACKOFF_SEC || '30', 10),
  // Kernel 账户部署 gas（平台代付一次性；未配置且账户未部署时 enable 报错）
  aaDeployerPrivateKey: process.env.AA_DEPLOYER_PRIVATE_KEY || '',

  // ── 已接入伙伴 API Key（登记于生产网关 .env）─────────────────────────────
  // 供网关内部按调用方 slug 读取伙伴 Key（代跑 / 归属校验等）。调用方侧仍用
  // 自己的 actora_... Key 调网关。未配置时为空字符串，能力按需降级。
  pocketxWalletApiKey: process.env.POCKETX_WALLET_API_KEY || '',
  reachApiKey: process.env.REACH_API_KEY || '',
}

// ---------------------------------------------------------------------------
// Fail-fast: never boot production with placeholder secrets.
// Placeholder defaults above exist only so `npm run dev` works without .env;
// a weak/missing secret in production silently breaks auth (or worse).
// ---------------------------------------------------------------------------
const PLACEHOLDER_SECRETS: Record<string, string> = {
  JWT_SECRET: 'dev-secret-change-me',
  CONVERSATION_SERVICE_TOKEN: 'change-me-in-production',
}

if (config.nodeEnv === 'production') {
  const missing: string[] = []
  for (const [name, placeholder] of Object.entries(PLACEHOLDER_SECRETS)) {
    if (!process.env[name] || process.env[name] === placeholder) missing.push(name)
  }
  if (missing.length > 0) {
    throw new Error(
      `[config] Missing required production environment variable(s): ${missing.join(', ')}. ` +
        `Refusing to start with a weak default secret.`
    )
  }
}
