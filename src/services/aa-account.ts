// ---------------------------------------------------------------------------
// Actora Gateway — 智能账户链上操作（ERC-4337 Kernel v3）
// ---------------------------------------------------------------------------
// 账户维度的低层能力，供会话生命周期（aa-session）与续订 cron（aa-renewal）复用：
//   - ensureAccountDeployed   平台代付部署智能账户（digest 依赖已部署账户 nonce）
//   - getAccountFunding       三类资金视图（native / EP deposit / escrow）
//   - hasOnChainSession       L12：链上 session 残留检测（isModuleInstalled）
//   - resolveExistingSessionId L12：解析残留 sessionId（登记表 → relay store 兜底）
// 不承载任何用户操作/业务状态。
// ---------------------------------------------------------------------------

import { createWalletClient, http, parseAbi, type Address, type Hex } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { getPool } from '../lib/db'
import { config } from '../config'
import { log } from './chain-data-reader'
import {
  AA_RELAY_PRODUCT,
  NATIVE_SYMBOL,
  aaPublicClient,
  getAaChainConfig,
  loadAaSdk,
  relayChainFor,
  relayEscrowFor,
  relayRequest,
  type AaChain,
} from '../lib/aa-relay'
import { type AccountFunding } from '../lib/aa-funding'

/**
 * 部署 Kernel 智能账户（平台代付 gas，一次性；digest 依赖已部署账户 currentNonce）。
 * 用与 aa-relay 相同输入（owner、salt=0、kernel cfg.kernelVersion）复算 factoryData 并
 * 校验预测地址与 relay 返回一致，防止部署错账户。
 * chain：账户所在的链（默认 内部测试链 保持既有行为）；未部署 AA 栈的链会由
 * getAaChainConfig 抛错（不会误用 内部测试链 的地址）。
 */
export async function ensureAccountDeployed(
  accountAddress: Address,
  ownerAddress: Address,
  chain: AaChain = 'bsc',
): Promise<boolean> {
  const aa = await loadAaSdk()
  const cfg = getAaChainConfig(chain)
  if (await aa.isAccountDeployed(cfg, accountAddress)) return true
  if (!config.aaDeployerPrivateKey) {
    throw new Error('AA_DEPLOYER_PRIVATE_KEY not configured — cannot deploy smart account')
  }
  const { factory, factoryData } = aa.encodeKernelFactoryData(cfg, ownerAddress, 0n, cfg.kernelVersion)
  const predicted = await aa.predictWithFactoryGetAddress(cfg, factoryData)
  if (!predicted || predicted.toLowerCase() !== accountAddress.toLowerCase()) {
    throw new Error(`account address mismatch (relay=${accountAddress}, predicted=${predicted ?? 'n/a'})`)
  }
  const chainObj = {
    id: cfg.chainId as number,
    name: chain,
    nativeCurrency: { name: NATIVE_SYMBOL[chain], symbol: NATIVE_SYMBOL[chain], decimals: 18 },
    rpcUrls: { default: { http: [cfg.rpcUrl as string] } },
  }
  const deployer = privateKeyToAccount(config.aaDeployerPrivateKey as Hex)
  const walletClient = createWalletClient({ chain: chainObj as any, transport: http(cfg.rpcUrl as string) })
  const tx = await walletClient.sendTransaction({
    chain: chainObj as any,
    account: deployer,
    to: factory,
    data: factoryData,
    value: 0n,
  })
  await aaPublicClient(chain).waitForTransactionReceipt({ hash: tx })
  const deployed = await aa.isAccountDeployed(cfg, accountAddress)
  if (!deployed) throw new Error(`account deployment failed (tx=${tx})`)
  log.info(`[aa-account] smart account deployed: ${accountAddress} (chain=${chain}, tx=${tx})`)
  return true
}

/**
 * 预测 owner（EOA）在某条链上 salt=0 的 Kernel 智能账户地址。
 *
 * 纯本地 CREATE2 计算（factory.getAddress），不发任何 RPC；输入与
 * ensureAccountDeployed 完全一致，也与 App 端派生规则相同（salt=0 + Kernel
 * cfg.kernelVersion）。用途：把「EOA 用户主体」与其「智能账户」关联起来 —— App
 * 的付款方是智能账户（escrow 事件的 user = 智能账户），但网关鉴权主体是 owner EOA，
 * 两者需要能被判定为同一人（见 services/agent-access.ts）。
 *
 * 失败（AA 配置缺失 / SDK 不可用）返回 null，调用方按「不可解析」降级。
 */
export async function predictSmartAccount(
  ownerAddress: string,
  chain: AaChain = 'bsc',
): Promise<string | null> {
  try {
    const aa = await loadAaSdk()
    const cfg = getAaChainConfig(chain)
    const { factoryData } = aa.encodeKernelFactoryData(
      cfg,
      ownerAddress as Address,
      0n,
      cfg.kernelVersion,
    )
    const predicted = await aa.predictWithFactoryGetAddress(cfg, factoryData)
    return predicted ? String(predicted).toLowerCase() : null
  } catch (err) {
    log.warn(`[aa-account] predict smart account failed: ${(err as Error).message}`)
    return null
  }
}

/** 智能账户资金视图（gas 自付预检：native / EntryPoint deposit / InfraXEscrow 三类）。
 *  实证见 docs/infrax-bundler-restore-handoff.md §5：native 付订阅费、EP deposit 付
 *  gas、escrow 付 relay A-10 服务费，三者 per-account 独立记账。按链读取。 */
export async function getAccountFunding(
  accountAddress: string,
  chain: AaChain = 'bsc',
): Promise<AccountFunding> {
  const client = aaPublicClient(chain)
  const cfg = getAaChainConfig(chain)
  const relayEscrow = relayEscrowFor(chain)
  const [nativeWei, epDepositWei, escrowWei] = await Promise.all([
    client.getBalance({ address: accountAddress as Address }).catch(() => 0n),
    client
      .readContract({
        address: cfg.entryPoint,
        abi: parseAbi(['function balanceOf(address) view returns (uint256)']),
        functionName: 'balanceOf',
        args: [accountAddress as Address],
      })
      .catch(() => 0n),
    client
      .readContract({
        address: relayEscrow as Address,
        abi: parseAbi(['function balanceOf(address) view returns (uint256)']),
        functionName: 'balanceOf',
        args: [accountAddress as Address],
      })
      .catch(() => 0n),
  ])
  return { nativeWei, epDepositWei, escrowWei }
}

/**
 * 探测账户链上是否已绑定 session validator（Kernel v3 单 session 结构）。
 * 用 Kernel v3.0-beta 的 ERC-7579 视图 isModuleInstalled(type=1 VALIDATOR, sessionModule)
 * 判定 —— eth_getStorageAt 探测 slot 0x7bcaa2… 是误报（那是常驻 ECDSA root
 * validator 的绑定，永远非零；2026-08-19 实证卸载 session 后该 slot 不变）。
 * eth_call 失败按无残留处理（不阻塞 enable；真残留会在 confirm 阶段被 bundler 拦截）。 */
export async function hasOnChainSession(
  accountAddress: string,
  chain: AaChain = 'bsc',
): Promise<boolean> {
  try {
    const client = aaPublicClient(chain)
    const cfg = getAaChainConfig(chain)
    return await client.readContract({
      address: accountAddress as Address,
      abi: parseAbi([
        'function isModuleInstalled(uint256 moduleType, address module, bytes additionalContext) view returns (bool)',
      ]),
      functionName: 'isModuleInstalled',
      args: [1n, cfg.sessionModule as Address, '0x' as Hex],
    })
  } catch {
    // 读不到按无残留处理（不阻塞 enable；真残留会在 confirm 阶段被 bundler 拦截）
    return false
  }
}

/** 解析链上残留 session 的 sessionId：① 历史登记行（最近一次 enable 最可能残留）；
 *  ② relay session store（网关表被清时兜底，product 维度隔离）。导出供单测。
 *  登记行与 relay 查询均**按链**限定（多链下 session 互不通用）。 */
export async function resolveExistingSessionId(
  subscriber: string,
  agentId: number,
  planId: number,
  accountAddress: string,
  chain: AaChain = 'bsc',
): Promise<string | null> {
  const { rows } = await getPool().query(
    `SELECT session_id FROM aa_auto_renew
     WHERE subscriber = $1 AND agent_id = $2 AND plan_id = $3 AND chain = $4 AND session_id IS NOT NULL
     ORDER BY updated_at DESC LIMIT 1`,
    [subscriber.toLowerCase(), agentId, planId, chain],
  )
  if (rows[0]?.session_id) return String(rows[0].session_id)
  // 方案 A：session 在 (subscriber, chain) 维度共享 —— 本次计划尚未登记（如开启第 2 个计划
  // 先触发 L12 撤销）时，用同链其他计划的 session_id 解析链上残留。
  const shared = await getPool().query(
    `SELECT session_id FROM aa_auto_renew
     WHERE subscriber = $1 AND chain = $2 AND session_id IS NOT NULL AND session_id <> ''
     ORDER BY updated_at DESC LIMIT 1`,
    [subscriber.toLowerCase(), chain],
  )
  if (shared.rows[0]?.session_id) return String(shared.rows[0].session_id)
  try {
    const list = await relayRequest(
      `/v1/wallet/session?chain=${encodeURIComponent(relayChainFor(chain))}&product=${AA_RELAY_PRODUCT}&account=${accountAddress}`,
    )
    const policies = Array.isArray(list) ? list : []
    // 取最后一条（store 按插入序，最后 = 最近一次 enable 的 session，最可能是链上残留）
    if (policies.length > 0) return String(policies[policies.length - 1].sessionId)
  } catch {
    // 查询失败按不可解析处理
  }
  return null
}
