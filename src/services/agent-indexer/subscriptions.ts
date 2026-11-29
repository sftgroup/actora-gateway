// ---------------------------------------------------------------------------
// Actora Gateway — Agent Indexer / subscriptions sync (SubscriptionManager)
// ---------------------------------------------------------------------------
// The contract has no "list subscriptions by agent" view, so the per-agent
// stats endpoint (GET /agents/:id/stats) cannot enumerate chain subscriptions
// directly. We maintain the chain_subscriptions table from SubscriptionCreated
// / SubscriptionRenewed / SubscriptionCancelled events (same pattern as plans).
// ---------------------------------------------------------------------------

import { ethers } from 'ethers'
import { getPool } from '../../lib/db'
import { CHAINS, MARKET_CHAINS, type ChainKey } from '../chain-config'
import { readIndexerCursor, advanceIndexerCursor } from '../../shared/indexer-cursor'
import { DEFAULT_CHAIN, chainConfigured, chainProvider } from './chain'
import { SUBSCRIPTION_DETAIL_ABI, CHAIN_STATUS_TO_DB, BILLING_PERIOD_NAMES } from './abi'
import {
  POLL_CHUNK_BLOCKS,
  POLL_HEAD_LAG,
  HISTORY_BACKFILL_DELAY_MS,
  SUBSCRIPTION_HISTORY_CURSOR,
  fetchHistoryChunk,
} from './logs'
import { indexerOwner } from './runtime'
import { getSharedBlockNumber } from '../block-head-cache'

/**
 * 链上事件/合约里带的是 legacy agentId（M2 canonical 身份迁移前），而 `agents.id`
 * 已是 canonical tokenId（见 055_agent_legacy_id.sql）。落 `chain_subscriptions` /
 * `subscription_plans` 前必须换成 canonical id，否则订阅会挂到不存在的 agent 上。
 * 未命中映射（canonical 原生 agent）时原样返回。
 */
export async function resolveCanonicalAgentId(chain: ChainKey, onChainAgentId: number): Promise<number> {
  // canonical id 优先：当前索引的 SubscriptionManager 已是 canonical 扩展，事件里带的
  // 就是 canonical tokenId。只有该 id 在库里不是任何 agent.id 时，才回落到 legacy 映射，
  // 避免 legacy id（如 1..22）与 canonical id 撞号时把事件写到别的 agent 名下。
  const { rows } = await getPool().query(
    `SELECT
       (SELECT id FROM agents WHERE chain = $1 AND id = $2 LIMIT 1) AS direct_id,
       (SELECT id FROM agents WHERE chain = $1 AND legacy_agent_id = $2 LIMIT 1) AS legacy_id`,
    [chain, onChainAgentId]
  )
  const row = rows[0] ?? {}
  return Number(row.direct_id ?? row.legacy_id ?? onChainAgentId)
}

/** 从链上读一次订阅详情；RPC 限流时短暂重试（回填期间 provider key 可能处于冷却）。 */
async function readSubscriptionOnChain(
  contract: ethers.Contract,
  subscriptionId: number,
): Promise<unknown> {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      return await contract.getSubscription(subscriptionId)
    } catch (err) {
      if (attempt === 1) {
        console.warn(`[agent-indexer] getSubscription(${subscriptionId}) failed: ${(err as Error).message}`)
        return null
      }
      await new Promise((r) => setTimeout(r, 1_000))
    }
  }
  return null
}

/** Fetch one subscription from chain and upsert it into chain_subscriptions. */
export async function fetchAndUpsertSubscription(subscriptionId: number, contract: ethers.Contract, chain: ChainKey = DEFAULT_CHAIN): Promise<boolean> {
  const pool = getPool()

  const raw = await readSubscriptionOnChain(contract, subscriptionId)
  if (!raw) return false
  // ethers v6 tuple → [subscriptionId, planId, agentId, subscriber, status,
  // planType, startDate, nextBillingDate, endDate, currentPeriodUsage,
  // totalUsage, remainingUsage, totalPaid, createdAt, lastPaymentDate, paymentToken]
  const [, planId, agentId, subscriber, status, , startDate, nextBillingDate, , , , , totalPaid, , , paymentToken] = raw as [
    bigint, bigint, bigint, string, bigint, bigint, bigint, bigint, bigint,
    bigint, bigint, bigint, bigint, bigint, bigint, string,
  ]

  const canonicalAgentId = await resolveCanonicalAgentId(chain, Number(agentId))

  // Billing period lives on the plan; the subscription only references planId.
  const plan = await contract.getPlan(planId).catch(() => null)
  const billingPeriod = plan ? Number(plan[8]) : 2 // default: monthly
  const period = BILLING_PERIOD_NAMES[billingPeriod] ?? 'month'
  // New contract settles funds immediately (no escrow), so funds_released = true.
  const dbStatus = CHAIN_STATUS_TO_DB[Number(status)] ?? 0

  await pool.query(
    `INSERT INTO chain_subscriptions (chain, subscription_id, agent_id, subscriber, status, started_at, expires_at, period, pay_token, amount_wei, plan_id, funds_released, updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,NOW())
     ON CONFLICT (chain, subscription_id) DO UPDATE SET
       agent_id = EXCLUDED.agent_id,
       subscriber = EXCLUDED.subscriber,
       status = EXCLUDED.status,
       started_at = EXCLUDED.started_at,
       expires_at = EXCLUDED.expires_at,
       period = EXCLUDED.period,
       pay_token = EXCLUDED.pay_token,
       amount_wei = EXCLUDED.amount_wei,
       plan_id = EXCLUDED.plan_id,
       funds_released = EXCLUDED.funds_released,
       updated_at = NOW()`,
    [chain, subscriptionId, canonicalAgentId, subscriber, dbStatus, Number(startDate), Number(nextBillingDate), period, paymentToken, totalPaid.toString(), Number(planId), true]
  )
  return true
}

/**
 * Backfill chain_subscriptions from SubscriptionCreated history (runs once on boot).
 *
 * ⚠️ 必须分块：Keel 上游（publicnode）对单次 `eth_getLogs` 的区块跨度有上限，
 * 一次性从 `subscriptionsSyncFromBlock` 扫到链头会被拒（`limit exceeded`）；
 * 旧实现用 `.catch(() => [])` 把失败吞成空数组，于是「回填 0 条」且无任何日志。
 */
export async function syncSubscriptionHistory(): Promise<number> {
  // 集群下两个实例都会走 background-jobs；只让 0 号实例回填，避免双份 getLogs
  // 把 Keel provider key 打到冷却（冷却后随后的 getSubscription 会失败）。
  if (!indexerOwner()) return 0

  let total = 0
  for (const chain of MARKET_CHAINS) {
    if (!chainConfigured(chain)) continue

    const provider = chainProvider(chain)
    const contract = new ethers.Contract(CHAINS[chain].subscriptionManager, SUBSCRIPTION_DETAIL_ABI, provider)
    const fromBlock = CHAINS[chain].subscriptionsSyncFromBlock

    let head: number
    try {
      head = await getSharedBlockNumber(chain, () => provider.getBlockNumber())
    } catch (err) {
      console.error(`[agent-indexer] subscription history head failed [${chain}]:`, (err as Error).message)
      continue
    }
    const latest = Math.max(fromBlock, head - POLL_HEAD_LAG)

    const savedCursor = await readIndexerCursor(SUBSCRIPTION_HISTORY_CURSOR, chain)
    const startBlock = savedCursor !== null ? Math.max(savedCursor + 1, fromBlock) : fromBlock
    if (startBlock > latest) {
      console.log(`[agent-indexer] Subscription history sync [${chain}]: up to date at block ${savedCursor}`)
      continue
    }

    const logs: ethers.EventLog[] = []
    let scannedTo = startBlock - 1
    let failedAt: number | null = null
    for (let from = startBlock; from <= latest; from += POLL_CHUNK_BLOCKS) {
      const to = Math.min(from + POLL_CHUNK_BLOCKS - 1, latest)
      let chunk: ethers.Log[]
      try {
        chunk = await fetchHistoryChunk(chain, from, to, (a, b) =>
          contract.queryFilter(contract.filters.SubscriptionCreated(), a, b) as Promise<ethers.Log[]>
        )
      } catch (err) {
        failedAt = from
        console.warn(
          `[agent-indexer] subscription history paused [${chain}] at ${from}: ${(err as Error).message.slice(0, 200)}`
        )
        break
      }
      logs.push(...(chunk as ethers.EventLog[]))
      scannedTo = to
      // 持久化游标：后续启动只补新区块，避免每次重启重扫部署以来的全部历史。
      await advanceIndexerCursor(SUBSCRIPTION_HISTORY_CURSOR, chain, to)
      await new Promise((r) => setTimeout(r, HISTORY_BACKFILL_DELAY_MS))
    }
    if (logs.length === 0) {
      console.log(
        `[agent-indexer] Subscription history sync [${chain}]: 0 logs (scanned ${startBlock}-${scannedTo}` +
          `${failedAt !== null ? `, paused at ${failedAt}` : ''})`
      )
      continue
    }

    const results = await Promise.allSettled(
      logs.map((log) => fetchAndUpsertSubscription(Number(log.args.subscriptionId), contract, chain))
    )
    const ok = results.filter(r => r.status === 'fulfilled' && r.value).length
    results
      .filter((r): r is PromiseRejectedResult => r.status === 'rejected')
      .slice(0, 3)
      .forEach((r) => console.warn(`[agent-indexer] subscription upsert failed [${chain}]: ${String(r.reason).slice(0, 200)}`))
    total += ok
    console.log(
      `[agent-indexer] Subscription history sync [${chain}]: ${ok}/${logs.length} (scanned ${startBlock}-${scannedTo}` +
        `${failedAt !== null ? `, paused at ${failedAt}` : ''})`
    )
  }
  return total
}
