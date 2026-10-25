// ---------------------------------------------------------------------------
// Actora Gateway — 订阅结算 → PaymentReputationOracleV2（免签名链上证据）
// ---------------------------------------------------------------------------
// 自动续订由网关持有的 session key 签发 UserOp，付款方是智能账户（ERC-1271），
// 既没有 EOA 私钥签名，也无法复用 submitSettlement 的 SettlementProof 签名。
//
// V2 的 `submitSubscriptionSettlement(agentId, subscriber, subscriptionId)` 改为
// **直读 SubscriptionManager 状态作为证据**：任何人可调用，第三方无需接触平台
// 数据库即可用链上公开数据重算同一结论。本模块负责：
//   1. 读该 subscriber 的全部订阅，挑出该 agent 最新的有效订阅 id；
//   2. 用 Oracle.lastSubscriptionIdOf 防重放（同一订阅只计一次）；
//   3. 平台 writer 发交易，并把结果写入 reputation_submissions
//      （reference = `subscription:<id>`）供镜像补偿任务复用。
//
// 线上三链部署的是 ERC8004SubscriptionManager（`getSubscription(uint256)` /
// `getUserSubscriptions(address)`），每次 subscribe() 新建一条订阅且 id 自增，
// 旧订阅保持 Active —— 因此「同一 agent 取最大 id」即最新一期。
//
// 失败一律不抛错（自动续订主流程不因信誉写入失败而失败），只落库 + 日志。
// ---------------------------------------------------------------------------

import { createPublicClient, createWalletClient, parseAbi, type Address, type Hex } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { config } from '../config'
import { getPool } from '../lib/db'
import { CHAINS, rpcTransport, type ChainKey } from './chain-config'
import { log } from './chain-data-reader'
import { oracleV2AddressFor, PAYMENT_REPUTATION_ORACLE_ABI } from './reputation-chain'
import { mirrorSubmission } from './reputation-mirror'

/** ERC8004SubscriptionManager.Subscription 的 16 字段元组。 */
const SUBSCRIPTION_TUPLE =
  '(uint256 subscriptionId, uint256 planId, uint256 agentId, address subscriber, uint8 status, uint8 planType, uint256 startDate, uint256 nextBillingDate, uint256 endDate, uint256 currentPeriodUsage, uint256 totalUsage, uint256 remainingUsage, uint256 totalPaid, uint256 createdAt, uint256 lastPaymentDate, address paymentToken)'

export const SUBSCRIPTION_MANAGER_READ_ABI = parseAbi([
  `function getUserSubscriptions(address user) view returns (${SUBSCRIPTION_TUPLE}[])`,
  `function getSubscription(uint256 subscriptionId) view returns ${SUBSCRIPTION_TUPLE}`,
])

const STATUS_CANCELLED = 1

/** viem 解码后的订阅结构（读取时只用到这几个字段）。 */
interface OnChainSubscription {
  subscriptionId: bigint
  agentId: bigint
  status: number
  totalPaid: bigint
}

export type SubscriptionSettlementStatus =
  | 'recorded'
  | 'already_recorded'
  | 'no_subscription'
  | 'cancelled'
  | 'not_configured'
  | 'writer_not_configured'
  | 'failed'

export interface SubscriptionSettlementResult {
  ok: boolean
  status: SubscriptionSettlementStatus
  subscriptionId?: number
  txHash?: string
  reason?: string
}

const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/

const publicClients: Partial<Record<ChainKey, ReturnType<typeof createPublicClient>>> = {}

function clientFor(chain: ChainKey) {
  if (!publicClients[chain]) {
    publicClients[chain] = createPublicClient({ transport: rpcTransport(chain) })
  }
  return publicClients[chain]!
}

function walletFor(chain: ChainKey) {
  const info = CHAINS[chain]
  const chainObj = {
    id: info.chainId,
    name: chain,
    nativeCurrency: { name: 'Native', symbol: 'NATIVE', decimals: 18 },
    rpcUrls: { default: { http: [info.rpcUrl] } },
  }
  const account = privateKeyToAccount(config.settlementWriterPrivateKey as Hex)
  const wallet = createWalletClient({ chain: chainObj as any, transport: rpcTransport(chain) })
  return { wallet, account, chainObj }
}

/** 该订阅在 reputation_submissions 中的稳定引用。 */
export function subscriptionReference(subscriptionId: number): string {
  return `subscription:${subscriptionId}`
}

async function markRow(
  chain: ChainKey,
  reference: string,
  status: 'submitted' | 'failed',
  error: string | null,
  txHash?: string,
): Promise<void> {
  try {
    await getPool().query(
      `UPDATE reputation_submissions
          SET status = $3, error = $4, tx_hash = COALESCE($5, tx_hash), updated_at = NOW()
        WHERE chain = $1 AND reference = $2`,
      [chain, reference, status, error, txHash ?? null],
    )
  } catch (err) {
    log.error(`[reputation-subscription] DB update failed (${chain}/${reference}): ${(err as Error).message}`)
  }
}

/**
 * 把该 (subscriber, agentId) 当前活跃订阅记为结算证据（免签名）。
 *
 * @param subscriber 订阅的链上付款方（自动续订场景 = 智能账户地址）
 */
export async function recordSubscriptionSettlement(input: {
  chain: ChainKey
  agentId: number
  subscriber: string
}): Promise<SubscriptionSettlementResult> {
  const { chain, agentId } = input
  const subscriber = String(input.subscriber ?? '').trim()
  if (!ADDRESS_RE.test(subscriber)) {
    return { ok: false, status: 'failed', reason: 'invalid_subscriber' }
  }

  const oracle = oracleV2AddressFor(chain)
  if (!ADDRESS_RE.test(oracle)) {
    return { ok: false, status: 'not_configured', reason: 'oracle_v2_not_configured' }
  }
  const manager = String(CHAINS[chain].subscriptionManager ?? '').trim()
  if (!ADDRESS_RE.test(manager)) {
    return { ok: false, status: 'not_configured', reason: 'subscription_manager_not_configured' }
  }
  if (!/^0x[0-9a-fA-F]{64}$/.test(config.settlementWriterPrivateKey)) {
    return { ok: false, status: 'writer_not_configured', reason: 'writer_not_configured' }
  }

  const client = clientFor(chain)
  const subscriberAddress = subscriber as Address

  // 该 subscriber 名下全部订阅：取该 agent 的 id 最大一条（= 最新一期）。
  let subscriptionId: number
  let status: number
  let amountPaid: bigint
  try {
    const subs = (await client.readContract({
      address: manager as Address,
      abi: SUBSCRIPTION_MANAGER_READ_ABI,
      functionName: 'getUserSubscriptions',
      args: [subscriberAddress],
    })) as readonly OnChainSubscription[]

    let best: OnChainSubscription | null = null
    for (const s of subs) {
      if (Number(s.agentId) !== agentId) continue
      const id = Number(s.subscriptionId)
      if (!Number.isSafeInteger(id) || id <= 0) continue
      if (!best || id > Number(best.subscriptionId)) best = s
    }
    if (!best) {
      return { ok: false, status: 'no_subscription', reason: 'no_subscription' }
    }
    subscriptionId = Number(best.subscriptionId)
    status = Number(best.status)
    amountPaid = best.totalPaid
  } catch (err) {
    const message = (err as Error).message ?? String(err)
    log.warn(`[reputation-subscription] read ${chain}#${agentId} failed: ${message}`)
    return { ok: false, status: 'failed', reason: message.slice(0, 300) }
  }

  if (status === STATUS_CANCELLED) {
    return { ok: false, status: 'cancelled', subscriptionId, reason: 'subscription_cancelled' }
  }
  if (amountPaid <= 0n) {
    return { ok: false, status: 'no_subscription', subscriptionId, reason: 'zero_amount' }
  }

  // 防重放：Oracle 已记录过同一或更新的订阅 id ⇒ 跳过。
  try {
    const last = (await client.readContract({
      address: oracle as Address,
      abi: PAYMENT_REPUTATION_ORACLE_ABI,
      functionName: 'lastSubscriptionIdOf',
      args: [subscriberAddress, BigInt(agentId)],
    })) as bigint
    if (BigInt(subscriptionId) <= last) {
      return { ok: true, status: 'already_recorded', subscriptionId }
    }
  } catch (err) {
    const message = (err as Error).message ?? String(err)
    log.warn(`[reputation-subscription] lastSubscriptionIdOf ${chain}#${agentId} failed: ${message}`)
    return { ok: false, status: 'failed', subscriptionId, reason: message.slice(0, 300) }
  }

  const reference = subscriptionReference(subscriptionId)
  const pool = getPool()
  try {
    const existing = await pool.query(
      `SELECT status FROM reputation_submissions WHERE chain = $1 AND reference = $2`,
      [chain, reference],
    )
    if (existing.rows[0]) {
      if (existing.rows[0].status !== 'failed') {
        return { ok: true, status: 'already_recorded', subscriptionId }
      }
      await pool.query(
        `UPDATE reputation_submissions
            SET status = 'pending', error = NULL, tx_hash = NULL, updated_at = NOW()
          WHERE chain = $1 AND reference = $2`,
        [chain, reference],
      )
    } else {
      await pool.query(
        `INSERT INTO reputation_submissions
           (reference, chain, agent_id, payer, amount_wei, status, submitted_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, 'pending', NOW(), NOW())
         ON CONFLICT (chain, reference) DO NOTHING`,
        [reference, chain, agentId, subscriber.toLowerCase(), amountPaid.toString()],
      )
    }
  } catch (err) {
    log.warn(`[reputation-subscription] DB claim failed (${chain}/${reference}): ${(err as Error).message}`)
  }

  const { wallet, account, chainObj } = walletFor(chain)
  try {
    const txHash = await wallet.writeContract({
      chain: chainObj as any,
      account,
      address: oracle as Address,
      abi: PAYMENT_REPUTATION_ORACLE_ABI,
      functionName: 'submitSubscriptionSettlement',
      args: [BigInt(agentId), subscriberAddress, BigInt(subscriptionId)],
    })
    await markRow(chain, reference, 'submitted', null, txHash)
    log.info(
      `[reputation-subscription] ${chain}/${reference} agent=${agentId} subscriber=${subscriber} tx=${txHash}`,
    )

    // 提交成功后异步镜像聚合信誉；失败由补偿任务重试。
    void mirrorSubmission({ chain, agentId, reference }).catch((err) =>
      log.warn(`[reputation-subscription] mirror trigger failed: ${(err as Error).message}`),
    )

    return { ok: true, status: 'recorded', subscriptionId, txHash }
  } catch (err) {
    const message = (err as Error).message ?? String(err)
    if (message.includes('SettlementAlreadyUsed')) {
      await markRow(chain, reference, 'submitted', 'already recorded on Oracle')
      return { ok: true, status: 'already_recorded', subscriptionId }
    }
    await markRow(chain, reference, 'failed', message.slice(0, 1000))
    log.error(`[reputation-subscription] ${chain}/${reference} failed: ${message}`)
    return { ok: false, status: 'failed', subscriptionId, reason: message.slice(0, 300) }
  }
}
