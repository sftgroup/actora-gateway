// ---------------------------------------------------------------------------
// Actora Gateway — Configuration
// ---------------------------------------------------------------------------

import dotenv from 'dotenv'
import { ZERO_ADDRESS } from './lib/constants'
dotenv.config()

/**
 * 按链前缀读取 AA 栈（`AA_<PREFIX>_*`）。
 * 五项全非空才算该链「具备 AA 能力」——判定见 lib/aa-relay 的 aaStackFor /
 * aaChainSupported。留空的链一律拒绝自动续订，绝不回退到 内部测试链。
 * 命名与既有 `AA_OXACHAIN_*` 键保持一致（内部测试链 直接用 config 常量，不经此函数）。
 */
function aaStackFromEnv(prefix: string) {
  return {
    entryPoint: process.env[`AA_${prefix}_ENTRYPOINT_V07`] || '',
    kernelFactory: process.env[`AA_${prefix}_FACTORY`] || '',
    kernelImplementation: process.env[`AA_${prefix}_IMPLEMENTATION`] || '',
    ecdsaValidator: process.env[`AA_${prefix}_ECDSA_VALIDATOR`] || '',
    sessionModule: process.env[`AA_${prefix}_SESSION_MODULE`] || '',
  }
}

export const config = {
  port: parseInt(process.env.PORT || '3090', 10),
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

  // MCP / On-chain read — Dual-chain
  // Sepolia
  rpcUrl: process.env.RPC_URL || 'https://ethereum-sepolia-rpc.publicnode.com',
  rpcUrlOxaChain: process.env.RPC_URL_OXACHAIN || 'https://rpc-oxa.0xainet.top',
  chainId: parseInt(process.env.CHAIN_ID || '11155111', 10),
  chainIdOxaChain: parseInt(process.env.CHAIN_ID_OXACHAIN || '19505', 10),

  identityRegistry: process.env.IDENTITY_REGISTRY || '0xe94ad380d3F8d08a7590eda0C84f354a93F96e5F',
  identityRegistryOxaChain: process.env.IDENTITY_REGISTRY_OXACHAIN || '0xbf5F9db266c8c97E3334466C88597Eb758AfE212',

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

  subscriptionManager: process.env.SUBSCRIPTION_MANAGER || '0xC15fE80b9d800abb72121F353a6ae6d6E9077E63',
  subscriptionManagerOxaChain: process.env.SUBSCRIPTION_MANAGER_OXACHAIN || '0x019AC9d945467478Dd371CDbD70cb2f325800E6B',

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
  a2aProtocolOxaChain: process.env.A2A_PROTOCOL_OXACHAIN || '0x7F42a7dC4A0F3C107664C3750bE1B5B6fa6BEb86',

  reputationRegistry: process.env.REPUTATION_REGISTRY || '0xeb6B410ea71b8d9dA0c96f6A91d35027CE143DC9',
  reputationRegistryOxaChain: process.env.REPUTATION_REGISTRY_OXACHAIN || '0x6a18C2664E1b42063860d864b6448b824d7B843F',

  configurationRegistry: process.env.CONFIGURATION_REGISTRY || '0x68DcE00e4C9077c94BC68016cD14B09557faEA6c',
  configurationRegistryOxaChain: process.env.CONFIGURATION_REGISTRY_OXACHAIN || '0x07280674ccc2898Fd038A9e3C22005CA83ffD2F8',

  multiEndpoint: process.env.MULTI_ENDPOINT || '0xEB5e866f186d4B73F97aa0d70B86f2C6e2e21Cb7',
  multiEndpointOxaChain: process.env.MULTI_ENDPOINT_OXACHAIN || '0xB361d04F49000013FC131D3C59C41c8486C64f8c',

  // BSC Mainnet (chain 56) — Agent 市场开通（2026-09-17 部署 DeployBsc.s.sol）
  rpcUrlBsc: process.env.RPC_URL_BSC || 'https://bsc-rpc.publicnode.com',
  chainIdBsc: parseInt(process.env.CHAIN_ID_BSC || '56', 10),
  plansSyncFromBlockBsc: parseInt(process.env.PLANS_SYNC_FROM_BLOCK_BSC || '122277574', 10),
  subscriptionsSyncFromBlockBsc: parseInt(process.env.SUBSCRIPTIONS_SYNC_FROM_BLOCK_BSC || '122277574', 10),
  identityRegistryBsc: process.env.IDENTITY_REGISTRY_BSC || '0xeF96D883e1082E3e102d925c8190A13EEC1ffF33',
  subscriptionManagerBsc: process.env.SUBSCRIPTION_MANAGER_BSC || '0x6f18Aa693e5062Ef98bBA5A865F225f2e652DF6b',
  a2aProtocolBsc: process.env.A2A_PROTOCOL_BSC || '0x842F0B9E85f5aBd9752B5ea20Cc888b94dBb5E16',
  reputationRegistryBsc: process.env.REPUTATION_REGISTRY_BSC || '0xBaDB0F3956252DE6e31aE749245E8bA6Fda288ee',
  configurationRegistryBsc: process.env.CONFIGURATION_REGISTRY_BSC || '0xd9B984cF591dc1C3663991e7D75c44C2bDE1a9BB',
  multiEndpointBsc: process.env.MULTI_ENDPOINT_BSC || '0x80Bc36634693d7935109f5cdbc95E64a9c1bdA6a',

  // ── Ethereum Mainnet / Base — 合约已部署（真实地址由 env 注入）──
  // chainConfigured() 会跳过未配置链（地址缺省为 ZERO_ADDRESS 时不启动 watcher）。
  // 未注入地址时该链不启用；填入真实地址 + 同步起始块，重启网关即开通。
  rpcUrlEthereum: process.env.RPC_URL_ETHEREUM || 'https://ethereum-rpc.publicnode.com',
  chainIdEthereum: parseInt(process.env.CHAIN_ID_ETHEREUM || '1', 10),
  plansSyncFromBlockEthereum: parseInt(process.env.PLANS_SYNC_FROM_BLOCK_ETHEREUM || '0', 10),
  subscriptionsSyncFromBlockEthereum: parseInt(process.env.SUBSCRIPTIONS_SYNC_FROM_BLOCK_ETHEREUM || '0', 10),
  identityRegistryEthereum: process.env.IDENTITY_REGISTRY_ETHEREUM || ZERO_ADDRESS,
  subscriptionManagerEthereum: process.env.SUBSCRIPTION_MANAGER_ETHEREUM || ZERO_ADDRESS,
  a2aProtocolEthereum: process.env.A2A_PROTOCOL_ETHEREUM || ZERO_ADDRESS,
  reputationRegistryEthereum: process.env.REPUTATION_REGISTRY_ETHEREUM || ZERO_ADDRESS,
  configurationRegistryEthereum: process.env.CONFIGURATION_REGISTRY_ETHEREUM || ZERO_ADDRESS,
  multiEndpointEthereum: process.env.MULTI_ENDPOINT_ETHEREUM || ZERO_ADDRESS,
  rpcUrlBase: process.env.RPC_URL_BASE || 'https://base-rpc.publicnode.com',
  chainIdBase: parseInt(process.env.CHAIN_ID_BASE || '8453', 10),
  plansSyncFromBlockBase: parseInt(process.env.PLANS_SYNC_FROM_BLOCK_BASE || '0', 10),
  subscriptionsSyncFromBlockBase: parseInt(process.env.SUBSCRIPTIONS_SYNC_FROM_BLOCK_BASE || '0', 10),
  identityRegistryBase: process.env.IDENTITY_REGISTRY_BASE || ZERO_ADDRESS,
  subscriptionManagerBase: process.env.SUBSCRIPTION_MANAGER_BASE || ZERO_ADDRESS,
  a2aProtocolBase: process.env.A2A_PROTOCOL_BASE || ZERO_ADDRESS,
  reputationRegistryBase: process.env.REPUTATION_REGISTRY_BASE || ZERO_ADDRESS,
  configurationRegistryBase: process.env.CONFIGURATION_REGISTRY_BASE || ZERO_ADDRESS,
  multiEndpointBase: process.env.MULTI_ENDPOINT_BASE || ZERO_ADDRESS,

  // ── Fiat subscriptions (A1) ──────────────────────────────────────────────
  // Empty keys = feature disabled (endpoints respond 503 with a clear hint).
  stripeSecretKey: process.env.STRIPE_SECRET_KEY || '',
  stripeWebhookSecret: process.env.STRIPE_WEBHOOK_SECRET || '',
  // Stripe API base — override for local mock servers / proxies (default = real Stripe).
  stripeApiBase: process.env.STRIPE_API_BASE || 'https://api.stripe.com/v1',
  // Auto-pricing for fiat checkout: when the caller sends planId without
  // amountCents, the on-chain plan price (wei) is converted with this
  // native-token → USD price: amountCents = (planWei / 1e18) × price × 100.
  // Default 1 (placeholder) — production MUST set the real token price.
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
  // micropayments; verify endpoints credit x402_balances.
  x402Enabled: process.env.X402_ENABLED === 'true',
  x402PayTo: process.env.X402_PAY_TO || '',
  x402PriceWei: process.env.X402_PRICE_WEI || '1000000000000000', // 0.001 native by default
  x402Chain: process.env.X402_CHAIN || 'oxachain',
  // OE-5: InfraXEscrow 托管合约地址（infraX projects/escrow 部署）。
  // 配置后 verify 校验 `tx.to == escrow` + Deposited 事件入账，资金进金库而非 EOA。
  x402EscrowAddress: process.env.X402_ESCROW_ADDRESS || '',
  // 逐链 escrow 金库（多链）。**键名对齐 infraX 口径 `X402_<CHAIN>_ESCROW_ADDRESS`**
  // （infraX 回执 §4.2；旧写法 `X402_ESCROW_ADDRESS_<CHAIN>` 已废弃，勿再使用 ——
  // 该地址必须与 payments 引擎做 `tx.to == escrow` 判定时用的地址**同值**）。
  // 内部测试链 沿用上面的 X402_ESCROW_ADDRESS（回退 AA_ESCROW_ADDRESS）；未配置的链
  // 不能用 x402 轨道（判定见 lib/aa-relay 的 escrowFor）。
  x402EscrowAddressBsc: process.env.X402_BSC_ESCROW_ADDRESS || '',
  x402EscrowAddressEthereum: process.env.X402_ETHEREUM_ESCROW_ADDRESS || '',
  x402EscrowAddressBase: process.env.X402_BASE_ESCROW_ADDRESS || '',

  // ── Agent Payer（t8，P2）：agent 自主钱包自动代付（InfraX MPC 钱包）─────
  // 需部署 infraX projects/mpc 服务并配置以下两项；未配置时 agent-payer 能力禁用。
  mpcServerUrl: process.env.MPC_SERVER_URL || '',
  mpcApiKey: process.env.MPC_API_KEY || '',

  // ── User Session Key auto-pay（AItrader REQ-1）────────────────────────────
  // 端用户授权 x402-pay Session Key 后，A2A 委派余额不足时经 infraX session-key 引擎
  // 自动代签转账 payTo 补足 ledger。依赖引擎（projects/session-key）部署并配置
  // SESSION_KEY_SERVER_URL；未配置时能力禁用，A2A 委派余额不足走现状人工付款。
  // 仅 EOA payTo 路径可用（未配置 escrow，见 user-session-payer.ts）。
  sessionKeyServerUrl: process.env.SESSION_KEY_SERVER_URL || '',
  sessionKeyApiToken: process.env.SESSION_KEY_API_TOKEN || '',
  sessionKeyChain: process.env.SESSION_KEY_CHAIN || 'oxachain',
  /** 浏览器可直连的引擎 baseUrl（创建会话等公开端点用）；缺省回退 SESSION_KEY_SERVER_URL。 */
  sessionKeyPublicUrl: process.env.SESSION_KEY_PUBLIC_URL || '',
  /** 内部测试链 ID（EIP-712 签名域 chainId）。 */
  sessionKeyChainId: Number(process.env.SESSION_KEY_CHAIN_ID || 19505),
  /** infraX 已交付「撤销时余额退回主钱包」（SESSION_KEY_BALANCE_RETURN=true）时为 true；
   *  对应需求见 docs/session-key-balance-return-requirement-infrax.md。false 时前端
   *  禁用「撤销并提取」，避免用户误撤销后 sessionAddress 余额被锁。 */
  sessionKeyBalanceReturn: process.env.SESSION_KEY_BALANCE_RETURN === 'true',

  // ── Stablecoin accept/verify (P3, x402 rail) ─────────────────────────────
  // When configured, the x402 v2 challenge also advertises an `exact` accept
  // paid in the token; verification scans the token's Transfer event.
  stablecoinEnabled: process.env.STABLECOIN_ENABLED === 'true',
  stablecoinAsset: process.env.STABLECOIN_ASSET || '',
  stablecoinDecimals: parseInt(process.env.STABLECOIN_DECIMALS || '6', 10),
  stablecoinPriceWei: process.env.STABLECOIN_PRICE_WEI || '1000000',
  stablecoinDomainName: process.env.STABLECOIN_DOMAIN_NAME || '',
  stablecoinPermit2: process.env.STABLECOIN_PERMIT2 || '',

  // ── Period scheme (P4, x402 rail) ────────────────────────────────────────
  // One authorization funds n periods; each period boundary charges without
  // re-signing (payment_authorizations).
  periodEnabled: process.env.PERIOD_ENABLED === 'true',
  periodPriceWei: process.env.PERIOD_PRICE_WEI || '2000000000000000',
  periodMaxPeriods: parseInt(process.env.PERIOD_MAX_PERIODS || '12', 10),

  // ── MPP payment channels (P2) ────────────────────────────────────────────
  // Payer pre-funds a channel on-chain, then signs cumulative vouchers;
  // consumption is settled in batch (threshold / interval).
  mppEnabled: process.env.MPP_ENABLED === 'true',
  mppDomain: process.env.MPP_DOMAIN || '',
  mppPayee: process.env.MPP_PAYEE || '',
  mppChain: process.env.MPP_CHAIN || 'oxachain',
  mppSettleThresholdWei: process.env.MPP_SETTLE_THRESHOLD_WEI || '1000000000000000000',
  mppSettleIntervalSec: parseInt(process.env.MPP_SETTLE_INTERVAL_SEC || '86400', 10),

  // ── ERC-4337 auto-renew（t9）─────────────────────────────────────────────
  // 自动续订 = 用户 EOA 一次授权（Kernel v3 智能账户 + session key）后，服务端
  // 在订阅到期前用 session key 签发 UserOp 调 subscribe(planId) 续订，用户自付
  // gas（智能账户需预存 内部测试币）。依赖 infraX aa-relay（POST /v1/session、/v1/userops）；
  // AA_AUTO_RENEW_ENABLED=true 且 AA_RELAY_URL/AA_RELAY_API_KEY 配置后能力启用。
  aaAutoRenewEnabled: process.env.AA_AUTO_RENEW_ENABLED === 'true',
  aaRelayUrl: process.env.AA_RELAY_URL || '',
  aaRelayApiKey: process.env.AA_RELAY_API_KEY || '',
  aaRelayChain: process.env.AA_RELAY_CHAIN || 'oxachain',
  // 多链 AA 栈（EntryPoint v0.7 + Kernel v3 三件套）。只有**配齐**的链才允许
  // 自动续订：地址为空 → 该链不可用（明确 422，绝不回退到 内部测试链，否则会在
  // 错误的链上发 UserOp）。内部测试链 / BSC / Ethereum / Base 均已配置
  // （内部测试链 走 0.3.0-beta，其余三链走缺省 0.3.1）。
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
  // 智能账户三类资金（实证见 docs/infrax-bundler-restore-handoff.md §5）：
  //   native 余额付订阅费（execute value）、EntryPoint deposit 付 UserOp gas、
  //   InfraXEscrow.balanceOf(account) 付 relay A-10 服务费（预扣固定费+预估 gas，
  //   实测约 0.00246 内部测试币/次 = 2460000000000000 wei）。续订前逐项预检。
  aaEscrowAddress:
    process.env.ESCROW_OXACHAIN_ADDRESS || process.env.AA_ESCROW_ADDRESS || '0x8bf8ffee86f1d4a160f0953eb13bedcbf99eaf9e',
  // 逐链 AA 服务费金库（relay A-10 计费）。**键名对齐 infraX 口径 `ESCROW_<CHAIN>_ADDRESS`**
  // （infraX 回执 §4.3；旧写法 `AA_RELAY_ESCROW_<CHAIN>` 已废弃）。内部测试链 走上面的
  // aaEscrowAddress（`ESCROW_OXACHAIN_ADDRESS`，回退生产现行的 `AA_ESCROW_ADDRESS`）。
  aaRelayEscrowBsc: process.env.ESCROW_BSC_ADDRESS || '',
  aaRelayEscrowEthereum: process.env.ESCROW_ETHEREUM_ADDRESS || '',
  aaRelayEscrowBase: process.env.ESCROW_BASE_ADDRESS || '',
  aaRelayServiceFeeWei: process.env.AA_RELAY_SERVICE_FEE_WEI || '2460000000000000',
  // 逐链预检阈值（留空 → 回退上面的全局值）。必须能按链覆盖：全局 2.46e15 是 内部测试链
  // 现网实测的单次预扣（0.00246 内部测试币），直接套到 ETH 主网会低估 gas。
  // 取值口径待 infraX 给（按链单次预扣上限，见 docs/aa-multichain-requirements-infrax.md AA-MC-6）。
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
  // 内部测试链 Kernel v3 AA 栈（对齐 infraX AA_SDK_TECH_DESIGN §8.3 生产地址，env 可覆盖）
  aaEntryPointOxaChain: process.env.AA_OXACHAIN_ENTRYPOINT_V07 || '0x97e4cddcffeaf4580bc6315fee512f2b2d82798a',
  aaKernelFactoryOxaChain: process.env.AA_OXACHAIN_FACTORY || '0xf8abe4510a6810d5ef26aa3222c0f63d32b757d1',
  aaKernelImplementationOxaChain: process.env.AA_OXACHAIN_IMPLEMENTATION || '0x5131d75af2126eba05edbb6bc24902c42d1b52b4',
  aaEcdsaValidatorOxaChain: process.env.AA_OXACHAIN_ECDSA_VALIDATOR || '0xb0d4f548e022b8a9d5b454ffb7f327ee2afeb16c',
  aaSessionModuleOxaChain: process.env.AA_OXACHAIN_SESSION_MODULE || '0xfbbca78d2d7d08c1163aa57a0056973ef4fd8c74',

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
