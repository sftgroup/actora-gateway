// ---------------------------------------------------------------------------
// Actora Gateway — Configuration
// ---------------------------------------------------------------------------

import dotenv from 'dotenv'
import { ZERO_ADDRESS } from './lib/constants'
dotenv.config()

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

  // SIWE-lite（P3）：允许的站点来源（完整 origin，逗号分隔）。留空回退 CORS_ORIGIN；
  // 两者都为空（开发环境）时跳过域白名单。旧客户端不传 ?origin= 时用 fallback 兜底，
  // 其挑战消息仍为旧格式，不受 SIWE 校验影响。
  siweOrigins: (process.env.SIWE_ORIGINS || process.env.CORS_ORIGIN || '')
    .split(',')
    .map((s) => s.trim().replace(/\/+$/, ''))
    .filter((s) => s && s !== '*'),
  siweFallbackOrigin: process.env.SIWE_FALLBACK_ORIGIN || 'http://localhost:3000',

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

  // /internal/v1 内部契约令牌（docs/INTERNAL_API.md）。按「调用方→被调用方」成对签发；
  // 未配置时回退 ORCHESTRATE_TOKEN，兼容存量调用方。
  internalApiToken: process.env.INTERNAL_API_TOKEN || '',

  // G4 支付契约的慢调用预算：settle 走链上 RPC / Keel gate ≥30s；
  // keel-authorize 内部 gate 预算 60s，外层取 90s。
  internalX402SettleTimeoutMs: Number(process.env.INTERNAL_X402_SETTLE_TIMEOUT_MS ?? 30_000),
  internalKeelAuthorizeTimeoutMs: Number(process.env.INTERNAL_KEEL_AUTHORIZE_TIMEOUT_MS ?? 90_000),
  // 写端点的幂等预占：Redis 不可用时默认 fail-closed（多 worker 下内存兜底会
  // 重复扣款）；仅单实例部署 / 测试环境显式允许退化为进程内存。
  internalIdemAllowMemory:
    process.env.NODE_ENV === 'test' || process.env.INTERNAL_IDEM_ALLOW_MEMORY === '1',

  // Public-facing Gateway URL — recorded on auto-approved developer integrations
  // so callers know which ACTORA_GATEWAY_URL to configure.
  publicGatewayUrl: process.env.PUBLIC_GATEWAY_URL || `http://127.0.0.1:${process.env.PORT || '3090'}`,

  // 进程内回环 API 地址。主站默认指向自身端口；actora-u3 以 PORT=3093 运行时
  // 必须显式设置 GATEWAY_INTERNAL_URL=http://127.0.0.1:3090，否则 MCP 工具
  // 回环调用（tenant / listing 等）会打到 U3 自身（未挂载这些路由）。
  internalGatewayUrl: (
    process.env.GATEWAY_INTERNAL_URL || `http://127.0.0.1:${process.env.PORT || '3090'}`
  ).replace(/\/+$/, ''),

  // ── U3 代理（/mcp、/api/v1/chain → actora-u3 :3093）──────────────────────
  // P1 阶段三起固定启用（无开关）；回滚 = 回退网关版本。
  u3ProxyUrl: (process.env.U3_PROXY_URL || 'http://127.0.0.1:3093').replace(/\/+$/, ''),
  // 首字节等待超时（socket 空闲语义）；流式响应开始后不再计时。
  // 与 MCP 工具执行上限（65s）对齐，可用 U3_PROXY_TIMEOUT_MS 覆盖。
  u3ProxyTimeoutMs:
    Number(process.env.U3_PROXY_TIMEOUT_MS) > 0 ? Number(process.env.U3_PROXY_TIMEOUT_MS) : 65_000,

  // ── U1 代理（G2+G4 前缀 → actora-u1 :3091）───────────────────────────────
  // P4-1 起启用（无开关）；回滚 = 回退网关版本 + 切回 actora-u1 的 current。
  u1ProxyUrl: (process.env.U1_PROXY_URL || 'http://127.0.0.1:3091').replace(/\/+$/, ''),
  // 首字节等待超时（socket 空闲语义）；SSE 响应开始后不再计时。
  u1ProxyTimeoutMs:
    Number(process.env.U1_PROXY_TIMEOUT_MS) > 0 ? Number(process.env.U1_PROXY_TIMEOUT_MS) : 65_000,
  // P6-1c：壳层拆分开关（默认关）。=1 时 G4 前缀与 tenant 内部契约改代理到
  // actora-g4 (:3094)，G2 前缀仍走 :3091（此时为 actora-g2）；未拆分时全部
  // 与历史一致落 actora-u1(:3091)，零行为变更。
  u1Split: process.env.U1_SPLIT === '1',
  // P6-2c：壳层 U2 拆分开关（默认关）。=1 时 G3 前缀与 G3 内部契约改代理到
  // actora-g3 (:3092)、G5 前缀与 G5 内部契约改代理到 actora-g5 (:3095)；
  // 未拆分时全部与历史一致落 actora-u2(:3092)，零行为变更。回滚 = U2_SPLIT=0。
  u2Split: process.env.U2_SPLIT === '1',

  // ── U2 代理（G3+G5 前缀 → actora-u2 :3092）───────────────────────────────
  // P4-2 起启用（无开关）；回滚 = 回退网关版本 + 切回 actora-u2 的 current。
  u2ProxyUrl: (process.env.U2_PROXY_URL || 'http://127.0.0.1:3092').replace(/\/+$/, ''),
  // 首字节等待超时（socket 空闲语义）；SSE 响应开始后不再计时。
  u2ProxyTimeoutMs:
    Number(process.env.U2_PROXY_TIMEOUT_MS) > 0 ? Number(process.env.U2_PROXY_TIMEOUT_MS) : 65_000,

  // ── P6-0 骨架：组级代理（G2/G4/G3/G5）───────────────────────────────────
  // 仅提供配置与组件；本序不新增挂载点，实际接管在 P6-1/P6-2。
  // 端口分配：G2 :3091（承接 U1）、G4 :3094、G3 :3092（承接 U2）、G5 :3095。
  g2ProxyUrl: (process.env.G2_PROXY_URL || 'http://127.0.0.1:3091').replace(/\/+$/, ''),
  g2ProxyTimeoutMs:
    Number(process.env.G2_PROXY_TIMEOUT_MS) > 0 ? Number(process.env.G2_PROXY_TIMEOUT_MS) : 65_000,
  g4ProxyUrl: (process.env.G4_PROXY_URL || 'http://127.0.0.1:3094').replace(/\/+$/, ''),
  g4ProxyTimeoutMs:
    Number(process.env.G4_PROXY_TIMEOUT_MS) > 0 ? Number(process.env.G4_PROXY_TIMEOUT_MS) : 65_000,
  g3ProxyUrl: (process.env.G3_PROXY_URL || 'http://127.0.0.1:3092').replace(/\/+$/, ''),
  g3ProxyTimeoutMs:
    Number(process.env.G3_PROXY_TIMEOUT_MS) > 0 ? Number(process.env.G3_PROXY_TIMEOUT_MS) : 65_000,
  g5ProxyUrl: (process.env.G5_PROXY_URL || 'http://127.0.0.1:3095').replace(/\/+$/, ''),
  g5ProxyTimeoutMs:
    Number(process.env.G5_PROXY_TIMEOUT_MS) > 0 ? Number(process.env.G5_PROXY_TIMEOUT_MS) : 65_000,

  // ── 可观测性 P1（issue #87）：[metrics] 周期汇总窗口（秒）─────────────────
  // 0 / 负值关闭 reporter；默认 60s。汇总行写 stdout，与 access log 同层。
  metricsIntervalSec:
    Number(process.env.METRICS_INTERVAL_SEC) >= 0 ? Number(process.env.METRICS_INTERVAL_SEC) : 60,

  a2aProtocol: process.env.A2A_PROTOCOL || '0x309C7447d89f3087A9924BB686d88df020F7e9cB',

  reputationRegistry: process.env.REPUTATION_REGISTRY || '0xeb6B410ea71b8d9dA0c96f6A91d35027CE143DC9',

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
  rpcUrlBase: process.env.RPC_URL_BASE || 'https://base-rpc.publicnode.com',
  chainIdBase: parseInt(process.env.CHAIN_ID_BASE || '8453', 10),
  plansSyncFromBlockBase: parseInt(process.env.PLANS_SYNC_FROM_BLOCK_BASE || '53011518', 10),
  subscriptionsSyncFromBlockBase: parseInt(process.env.SUBSCRIPTIONS_SYNC_FROM_BLOCK_BASE || '53011518', 10),
  identitySyncFromBlockBase: parseInt(process.env.IDENTITY_SYNC_FROM_BLOCK_BASE || '53011518', 10),
  identityRegistryBase: process.env.IDENTITY_REGISTRY_BASE || '0x8004A169FB4a3325136EB29fA0ceB6D2e539a432',
  subscriptionManagerBase: process.env.SUBSCRIPTION_MANAGER_BASE || '0x41A42cDe1bd7AA39a9beB3745Ae08f50e8656B36',
  a2aProtocolBase: process.env.A2A_PROTOCOL_BASE || '0x88cce24854505e2d3DC8625a0Bf27Cca10f901C1',
  reputationRegistryBase: process.env.REPUTATION_REGISTRY_BASE || '0x8004BAa17C55a88189AE136b182e5fdA19dE9b63',

  // ── ERC-8004 官方 canonical 单例（BSC / ETH / Base 三链同址）─────────────
  // 身份层唯一来源；扩展合约（Oracle / Validation / Settlement）以它为构造依赖。
  canonicalIdentityRegistry:
    process.env.CANONICAL_IDENTITY_REGISTRY || '0x8004A169FB4a3325136EB29fA0ceB6D2e539a432',
  /** canonical 身份索引白名单（`bsc:1,2;base:3`）；空 = 该链不再索引，禁止全量扫描。 */
  canonicalAgentWhitelist: parseAgentWhitelist(process.env.CANONICAL_AGENT_WHITELIST || ''),
  /**
   * 认领是否仍要求「已在候选池 / platform_agents」。
   * canonical 链的自动发现被关闭（共享单例，全量扫描不可行），自发布的新 Agent 永远
   * 进不了候选池。默认关闭该要求，仅凭「签名 + 链上 ownerOf 复核」认领（与 claim
   * 既有校验等价）；设 AGENT_CLAIM_REQUIRE_CANDIDATE=1 可恢复旧行为。
   */
  agentClaimRequireCandidate: (process.env.AGENT_CLAIM_REQUIRE_CANDIDATE ?? '0') === '1',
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

  // ── RPC 降载开关（2026-11-07）────────────────────────────────────────────
  // P0-1：后台链轮询只在 0 号实例运行（lib/instance.ts）。下面两个开关是独立
  // 回滚入口：false 时对应 job 完全不启动，不会产生任何链读。
  a2aWorkerEnabled: process.env.A2A_WORKER_ENABLED !== 'false',
  agentIndexerEnabled: process.env.AGENT_INDEXER_ENABLED !== 'false',
  // P0-2：任务发现模式。
  //   targeted（默认）：只读「DB 里有未完成任务」+「本轮新增 TaskCreated 事件」的 agent；
  //   legacy：旧行为（全表遍历 bsc agents 后逐个 getAgentTasks），仅作回滚。
  a2aDiscoveryMode: (process.env.A2A_DISCOVERY_MODE === 'legacy' ? 'legacy' : 'targeted') as 'legacy' | 'targeted',
  // 单轮最多扫多少块 TaskCreated 日志（追赶积压时分多轮）。
  a2aTaskScanBlocks: parseInt(process.env.A2A_TASK_SCAN_BLOCKS || '2000', 10),
  // 首次运行（无游标）回看的块数：覆盖部署瞬间仍在等待处理的存量任务。
  a2aTaskLookbackBlocks: parseInt(process.env.A2A_TASK_LOOKBACK_BLOCKS || '7200', 10),
  // P1-2：indexer 单轮最多拉几个分块（积压时分多轮，避免一轮打满上游 RPM）。
  indexerMaxChunksPerTick: parseInt(process.env.INDEXER_MAX_CHUNKS_PER_TICK || '3', 10),

  // ── 公开只读 RPC 代理（POST /rpc/:chain）────────────────────────────────
  // 前端 / App 不带 key，经网关转发。按链限流：Keel 的 ETH/Base 上游目前只有
  // publicnode 60 rpm 可用，网关留出余量给 indexer；BSC 有多个 Infura 槽位，可放宽。
  publicRpcLimitBsc: parseInt(process.env.PUBLIC_RPC_LIMIT_BSC || '200', 10),
  publicRpcLimitEthereum: parseInt(process.env.PUBLIC_RPC_LIMIT_ETHEREUM || '40', 10),
  publicRpcLimitBase: parseInt(process.env.PUBLIC_RPC_LIMIT_BASE || '40', 10),
  publicRpcLimitSepolia: parseInt(process.env.PUBLIC_RPC_LIMIT_SEPOLIA || '60', 10),

  // ── Fiat（平台自营套餐 tenant-plan）────────────────────────────────────
  // 平台 Stripe 只负责「用平台账户买平台自己的套餐」；Agent 订阅的法币由发布者
  // 自备收款链接（agent_listings.payment_link_url），平台不代收。
  //   STRIPE_SECRET_KEY     创建 Checkout Session（缺失 → 前端法币入口置灰）
  //   STRIPE_WEBHOOK_SECRET 验签（缺失 → POST /payments/webhook 返回 503）
  //   STRIPE_API_BASE       默认 https://api.stripe.com/v1（测试可指向 mock）
  stripeSecretKey: process.env.STRIPE_SECRET_KEY || '',
  stripeWebhookSecret: process.env.STRIPE_WEBHOOK_SECRET || '',
  stripeApiBase: (process.env.STRIPE_API_BASE || 'https://api.stripe.com/v1').replace(/\/$/, ''),
  // 中心化 Agent 没有链上原生币计价，计划美元价 → 内部 wei 镜像按此单位价换算
  // （正常就是 1，不是行情汇率）。
  fiatTokenUsdPrice: parseFloat(process.env.FIAT_TOKEN_USD_PRICE || '1'),
  // 上面缺省 1 只适用于「内部 wei 镜像」（中心化计划按 1:1 记账）。对外收款的
  // 套餐价格必须显式配置该变量，否则 $29 会被当成 29 个原生币 —— 禁止暴露
  // 链上支付金额（T9-4 定价守卫）。
  fiatTokenUsdPriceConfigured: Boolean(process.env.FIAT_TOKEN_USD_PRICE),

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

  // ── Keel 托管 x402 gate（标准 EIP-3009 / Permit2 / Solana SVM 轨）─────────
  // 与上面的 collector 轨独立：这里由 Keel 验签、代付 gas、扣次并回执，资金
  // 直达 `keelX402PayTo`（必须在 Keel 侧登记 approved）。挑战同时下发
  // Base USDC（eip3009）与 Solana USDC（svm）；Solana 收款地址未配置时只下发 Base。
  keelX402Enabled: process.env.KEEL_X402_ENABLED === 'true',
  keelX402PaymentsUrl: process.env.KEEL_X402_PAYMENTS_URL || 'https://keel.codes/v1/payment',
  keelX402PaymentsKey: process.env.KEEL_X402_PAYMENTS_KEY || '',
  keelX402PayTo:
    process.env.KEEL_X402_PAY_TO || '0x1663ed8ebd398aead19fea2ee676fad4bfffbdcb',
  keelX402ServiceName: process.env.KEEL_X402_SERVICE_NAME || 'actora-agent-call',
  // Solana 收款地址（空 = 不下发 Solana accept）。必须是 keel facilitator 侧
  // 已登记 approved 的地址。
  keelX402SolanaPayTo: process.env.KEEL_X402_SOLANA_PAY_TO || '',
  keelX402SolanaNetwork:
    process.env.KEEL_X402_SOLANA_NETWORK || 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp',
  keelX402SolanaUsdcMint:
    process.env.KEEL_X402_SOLANA_USDC_MINT || 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
  // facilitator 垫 gas 公钥（`/x402/supported` 的 `extra.feePayer`）。
  keelX402SolanaFeePayer:
    process.env.KEEL_X402_SOLANA_FEE_PAYER || 'GmLPf8FZxR7LY4UAoZer3jk1pFdonL8rdZ8MaBgnxPCu',

  // ── 订单专属收款地址（Keel WaaS）─────────────────────────────────────────
  // 仅邮箱订单建一次性地址（docs/DEPOSIT_ADDRESS_DESIGN.md §12）。关闭时
  // 下单回落平台共享地址 + 手工 txHash 核销；钱包订单永远不建址。
  depositAddressesEnabled: process.env.DEPOSIT_ADDRESSES_ENABLED === 'true',
  /** 灰度链列表（逗号分隔），默认仅 bsc。 */
  depositAddressChains: (process.env.DEPOSIT_ADDRESS_CHAINS || 'bsc')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean),
  /** 地址 / 订单有效期（分钟），默认 60。 */
  depositAddressTtlMinutes: Number(process.env.DEPOSIT_ADDRESS_TTL_MINUTES ?? 60),
  /** 扫链间隔（毫秒），默认 20s。 */
  depositScanIntervalMs: Number(process.env.DEPOSIT_SCAN_INTERVAL_MS ?? 20_000),
  /** 只剩过期订单时的降频间隔（毫秒），默认 5min。 */
  depositScanSlowIntervalMs: Number(process.env.DEPOSIT_SCAN_SLOW_INTERVAL_MS ?? 300_000),
  /** 过期后继续扫链的宽限窗口（小时），默认 24；超出不再扫。 */
  depositScanGraceHours: Number(process.env.DEPOSIT_GRACE_HOURS ?? 24),
  /** 核销所需确认数（未达标只等下一轮，不落库）。 */
  depositConfirmationsBsc: Number(process.env.DEPOSIT_CONFIRMATIONS_BSC ?? 15),
  depositConfirmationsEthereum: Number(process.env.DEPOSIT_CONFIRMATIONS_ETHEREUM ?? 12),
  depositConfirmationsBase: Number(process.env.DEPOSIT_CONFIRMATIONS_BASE ?? 15),
  /** 归集间隔（毫秒），默认 1h；<=0 关闭。 */
  depositSweepIntervalMs: Number(process.env.DEPOSIT_SWEEP_INTERVAL_MS ?? 3_600_000),
  /** 归集阈值（折合美元），默认 $20。 */
  depositSweepMinUnitsUsd: Number(process.env.DEPOSIT_SWEEP_MIN_UNITS_USD ?? 20),
  /** 归集金库地址；可按链覆盖，缺省用 DEPOSIT_SWEEP_TREASURY_ADDRESS。 */
  depositSweepTreasuryAddress: process.env.DEPOSIT_SWEEP_TREASURY_ADDRESS || '',
  depositSweepTreasuryBsc: process.env.DEPOSIT_SWEEP_TREASURY_BSC || '',
  depositSweepTreasuryEthereum: process.env.DEPOSIT_SWEEP_TREASURY_ETHEREUM || '',
  depositSweepTreasuryBase: process.env.DEPOSIT_SWEEP_TREASURY_BASE || '',
  /** Keel WaaS 建址 / 流水 / 归集所用 API Key（`sk_wallet_*`）。 */
  keelWalletApiKey: process.env.KEEL_WALLET_API_KEY || '',
  keelBaseUrl: process.env.KEEL_BASE_URL || 'https://keel.codes',
  keelRpcBaseUrl: process.env.KEEL_RPC_BASE_URL || 'https://rpc.keel.codes',
  /** Keel chain-rpc 池状态接口覆盖；为空时按 CHAIN_RPC_URL 推导（兼容 rpc.keel.codes）。 */
  keelStatusUrl: process.env.KEEL_STATUS_URL || '',

  // ── x402 防滥用与容量告警 ────────────────────────────────────────────────
  /** 单 Agent 每分钟最多发起多少次结算尝试（含挑战）。0 = 关闭。 */
  x402AgentRpmLimit: Number(process.env.X402_AGENT_RPM_LIMIT ?? 10),
  /** 单租户每个 UTC 自然日最多成功结算次数。0 = 关闭。 */
  x402TenantDailyLimit: Number(process.env.X402_TENANT_DAILY_LIMIT ?? 200),
  /** 异常循环检测窗口（分钟）与同一 payer→agent 的最大次数。 */
  x402LoopWindowMinutes: Number(process.env.X402_LOOP_WINDOW_MINUTES ?? 10),
  x402LoopMaxSettles: Number(process.env.X402_LOOP_MAX_SETTLES ?? 30),
  /** Keel 次数包余量告警阈值（次）。生产当前余量约 490，阈值留足补包时间。 */
  x402PackMinCalls: Number(process.env.X402_PACK_MIN_CALLS ?? 300),
  /** settler 水位告警阈值（wei）。 */
  x402SettlerMinBalanceWei:
    process.env.X402_SETTLER_MIN_BALANCE_WEI || '400000000000000',
  /** settler 水位状态接口；为空时回落到链上地址余额检查。 */
  x402SettlerStatusUrl: process.env.X402_SETTLER_STATUS_URL || '',
  /** settler 地址：无状态接口时读该地址原生币余额兜底。 */
  x402SettlerAddress: process.env.X402_SETTLER_ADDRESS || '',
  /** settler 地址所在链（bsc / ethereum / base，默认 base）。 */
  x402SettlerChain: process.env.X402_SETTLER_CHAIN || 'base',
  /** 告警 Webhook（JSON POST）；为空时只写结构化日志。 */
  x402AlertWebhookUrl: process.env.X402_ALERT_WEBHOOK_URL || '',
  /** 容量巡检间隔（毫秒），默认 15 分钟。 */
  x402MonitorIntervalMs: Number(process.env.X402_MONITOR_INTERVAL_MS ?? 900_000),
  /** Keel listing 增量对账间隔（毫秒），默认 1 小时；<=0 关闭。 */
  x402ListingReconcileIntervalMs: Number(
    process.env.X402_LISTING_RECONCILE_INTERVAL_MS ?? 3_600_000,
  ),

  // ── 统一告警通道（飞书 / 通用 Webhook）──────────────────────────────────
  /** 飞书自定义机器人 Webhook；配置后所有平台告警同时推送到飞书。 */
  alertFeishuWebhookUrl: process.env.ALERT_FEISHU_WEBHOOK_URL || '',
  /** 飞书机器人开启「签名校验」时的密钥。 */
  alertFeishuSecret: process.env.ALERT_FEISHU_SECRET || '',
  /** 通用 JSON Webhook（与飞书可同时配置）。 */
  alertWebhookUrl: process.env.ALERT_WEBHOOK_URL || '',
  /** 统一去重窗口（毫秒），默认 5 分钟。 */
  alertDedupeMs: Number(process.env.ALERT_DEDUPE_MS ?? 300_000),
  /** 入金指标巡检间隔（毫秒），默认 10 分钟；<=0 关闭。 */
  depositAlertIntervalMs: Number(process.env.DEPOSIT_ALERT_INTERVAL_MS ?? 600_000),
  /** 入金指标去重窗口（毫秒），默认 30 分钟。 */
  depositAlertDedupeMs: Number(process.env.DEPOSIT_ALERT_DEDUPE_MS ?? 1_800_000),

  // ── 平台订单对账（P9）────────────────────────────────────────────────────
  /** 对账间隔（毫秒），默认 1 小时；<=0 关闭。 */
  orderReconcileIntervalMs: Number(process.env.ORDER_RECONCILE_INTERVAL_MS ?? 3_600_000),
  /** paid 后多少分钟仍未授予才告警，默认 10 分钟。 */
  orderReconcileGraceMinutes: Number(process.env.ORDER_RECONCILE_GRACE_MINUTES ?? 10),
  /** 同一差异类型的去重窗口（毫秒），默认 6 小时。 */
  orderReconcileDedupeMs: Number(process.env.ORDER_RECONCILE_DEDUPE_MS ?? 21_600_000),

  // ── WS9 结算承诺中继（Option A：SettlementRegistry）───────────────────────
  // 默认关闭。开启后把 PC-4 `getSettlement(reference)` 的记录写入链上
  // SettlementRegistry，供 PaymentReputationOracle 在非 ERC-8183 轨道上核验。
  // writer 地址须先由 Oracle 部署脚本 `SETTLEMENT_WRITER` 授权。
  settlementCommitEnabled: process.env.SETTLEMENT_COMMIT_ENABLED === 'true',
  settlementRegistryAddress: process.env.SETTLEMENT_REGISTRY_ADDRESS || '',
  settlementWriterPrivateKey: process.env.SETTLEMENT_WRITER_PRIVATE_KEY || '',
  settlementCommitChain: process.env.SETTLEMENT_COMMIT_CHAIN || 'bsc',

  // ── 按次付费结算链 ───────────────────────────────────────────────────────
  // 未订阅时返回 402 载荷所用的结算链（USDC 单价 / 开发者 payout_address）。
  // 按次自动代扣（session key）已随 AA 下线，网关不再代付。
  perCallChain: process.env.PER_CALL_CHAIN || 'bsc',

  // ── MCP OAuth 2.0（Claude Connectors 目录前置）────────────────────────────
  // 默认关闭：关闭时 /oauth/* 与 /.well-known/oauth-* 返回 404、/mcp/oauth 未启用，
  // 现有 Bearer JWT 链路不受影响。设计见 docs/OAUTH_DESIGN.md。
  oauthEnabled: process.env.OAUTH_ENABLED === 'true',
  oauthIssuer: (process.env.OAUTH_ISSUER || 'https://actora.codes').replace(/\/+$/, ''),
  oauthConsentUrl:
    process.env.OAUTH_CONSENT_URL ||
    `${(process.env.FRONTEND_URL || 'https://actora.codes').replace(/\/+$/, '')}/oauth/consent`,
  /** access token（HS256 JWT）有效期 */
  oauthAccessTtlSec: parseInt(process.env.OAUTH_ACCESS_TTL_SEC || '3600', 10),
  /** refresh token 有效期（默认 30 天） */
  oauthRefreshTtlSec: parseInt(process.env.OAUTH_REFRESH_TTL_SEC || '2592000', 10),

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

  // ── Period scheme（已下线，2026-11-10）────────────────────────────────────
  // 预付周期授权（/payments/period/*、payment_authorizations 逐期扣款）与现行
  // 「订阅直付 + 按次直付」口径不一致，已删除；PERIOD_* 环境变量不再读取。

  // ── MPP payment channels（已退役）────────────────────────────────────────
  // payments 0.3.0 移除 MPP rail；这些键仅保留给历史部署脚本兼容，代码不再读取。

  // ── AA（ERC-4337 智能账户）已下线（2026-11-08）───────────────────────────
  // 自动续订 daemon、session key 按次代扣、spend-policy 全部移除。订阅改为门市价
  // 直付（x402 / Stripe），平台不经手资金、不代签、不代付。
  //
  // 例外：/bundler 仍保留 —— 移动端钱包（pocketx）用自有智能账户转账，需要网关
  // 代持 sk_wallet_* 广播 UserOp；这与平台自动续订/按次代扣无关。
  aaRelayChain: process.env.AA_RELAY_CHAIN || 'bsc',
  aaBundlerUrl: process.env.AA_BUNDLER_URL || 'https://keel.codes',
  aaBundlerApiKey: process.env.AA_BUNDLER_API_KEY || '',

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
// 双端共用弱 token 名单：Gateway 与 Conversation Service 必须保持一致；
// 任一值出现在生产环境即视为未配置，拒绝启动。
const WEAK_INTERNAL_TOKEN_VALUES = new Set([
  'change-me-in-production',
  'change-me-match-gateway',
  'change-me-match-conversation-service',
  'actora-conv-internal-token-2026',
])
const PLACEHOLDER_SECRETS: Record<string, string> = {
  JWT_SECRET: 'dev-secret-change-me',
}

if (config.nodeEnv === 'production') {
  const missing: string[] = []
  for (const [name, placeholder] of Object.entries(PLACEHOLDER_SECRETS)) {
    if (!process.env[name] || process.env[name] === placeholder) missing.push(name)
  }
  for (const name of ['CONVERSATION_SERVICE_TOKEN', 'ORCHESTRATE_TOKEN']) {
    const value = process.env[name]
    if (!value || WEAK_INTERNAL_TOKEN_VALUES.has(value)) missing.push(name)
  }
  if (missing.length > 0) {
    throw new Error(
      `[config] Missing required production environment variable(s): ${missing.join(', ')}. ` +
        `Refusing to start with a weak default secret.`
    )
  }
}
