// ---------------------------------------------------------------------------
// Actora Gateway — Agent Indexer / plans sync (SubscriptionManager)
// ---------------------------------------------------------------------------
// The SubscriptionManager has no "list plans by agent" view, so we maintain a
// plans table from PlanCreated events (same event-driven pattern as agents).
// ---------------------------------------------------------------------------

import { ethers } from 'ethers'
import { getPool } from '../../lib/db'
import { CHAINS, MARKET_CHAINS, type ChainKey } from '../chain-config'
import { readIndexerCursor, advanceIndexerCursor } from '../../shared/indexer-cursor'
import { DEFAULT_CHAIN, chainConfigured, chainProvider } from './chain'
import { SUBSCRIPTION_ABI, BILLING_PERIOD_NAMES } from './abi'
import {
  POLL_CHUNK_BLOCKS,
  POLL_HEAD_LAG,
  HISTORY_BACKFILL_DELAY_MS,
  PLAN_HISTORY_CURSOR,
  fetchHistoryChunk,
} from './logs'
import { indexerOwner } from './runtime'
import { resolveCanonicalAgentId } from './subscriptions'
import { getSharedBlockNumber } from '../block-head-cache'

// fetchHistoryChunk 定义在 ./logs（与订阅回填共用）；此处再导出，保持 plans 模块的符号面。
export { fetchHistoryChunk }

/** 从链上读一次套餐详情；RPM 冷却时短暂重试。 */
async function readPlanOnChain(contract: ethers.Contract, planId: number): Promise<unknown> {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      return await contract.getPlan(planId)
    } catch (err) {
      if (attempt === 1) {
        console.warn(`[agent-indexer] getPlan(${planId}) failed: ${(err as Error).message}`)
        return null
      }
      await new Promise((r) => setTimeout(r, 1_500))
    }
  }
  return null
}

/** Fetch one plan from chain and upsert it into the plans table. */
export async function fetchAndUpsertPlan(planId: number, contract: ethers.Contract, chain: ChainKey = DEFAULT_CHAIN): Promise<boolean> {
  const pool = getPool()

  const raw = await readPlanOnChain(contract, planId)
  if (!raw) return false
  // ethers v6 tuple → [planId, agentId, name, description, planType, token,
  // subscriptionPrice, usagePrice, billingPeriod, maxUsage, totalUsageLimit,
  // isActive, createdAt, platformFeePercentage]
  const [, agentId, name, description, planType, token, subscriptionPrice, usagePrice,
    billingPeriod, maxUsage, totalUsageLimit, active, , platformFee] = raw as [
    bigint, bigint, string, string, bigint, string, bigint, bigint, bigint,
    bigint, bigint, boolean, bigint, bigint,
  ]
  // New contract has no `creator` field — the plan creator is the identity owner.
  const creator = await fetchAgentOwner(contract, Number(agentId))
  const period = BILLING_PERIOD_NAMES[Number(billingPeriod)] ?? 'month'
  // 链上是 legacy agentId，表里统一 canonical id（见 resolveCanonicalAgentId）。
  const canonicalAgentId = await resolveCanonicalAgentId(chain, Number(agentId))

  await pool.query(
    `INSERT INTO subscription_plans (chain, plan_id, agent_id, creator, name, description,
       plan_type, price, usage_price, period, pay_token, trial_days, max_usage,
       total_usage_limit, platform_fee_bps, active, updated_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,0,$12,$13,$14,$15,NOW())
     ON CONFLICT (chain, plan_id) DO UPDATE SET
       agent_id = EXCLUDED.agent_id,
       creator = EXCLUDED.creator,
       name = EXCLUDED.name,
       description = EXCLUDED.description,
       plan_type = EXCLUDED.plan_type,
       price = EXCLUDED.price,
       usage_price = EXCLUDED.usage_price,
       period = EXCLUDED.period,
       pay_token = EXCLUDED.pay_token,
       trial_days = EXCLUDED.trial_days,
       max_usage = EXCLUDED.max_usage,
       total_usage_limit = EXCLUDED.total_usage_limit,
       platform_fee_bps = EXCLUDED.platform_fee_bps,
       active = EXCLUDED.active,
       updated_at = NOW()`,
    [
      chain, planId, canonicalAgentId, creator, name, description,
      Number(planType), subscriptionPrice.toString(), usagePrice.toString(), period, token,
      maxUsage.toString(), totalUsageLimit.toString(), Number(platformFee), active,
    ]
  )
  return true
}

/**
 * 平台费率变更 → 回写该 agent 的全部 plan。
 *
 * 合约的 `setAgentPlatformFee` 会遍历 agent 名下**每个 plan**各发一次
 * `PlatformFeeUpdated`（旧值不同、新值相同），因此这里按 agentId 一次性
 * UPDATE 即可；重复事件天然幂等。
 *
 * 事件携带的是 legacy agentId，落库前先换成 canonical id。若该 agent 的
 * plan 尚未索引（UPDATE 影响 0 行），随后的 PlanCreated 回填会用链上实时
 * 值覆盖，最终一致。
 */
export async function applyPlatformFeeUpdate(
  chain: ChainKey,
  onChainAgentId: number,
  feePercentage: number,
): Promise<number> {
  const canonicalAgentId = await resolveCanonicalAgentId(chain, onChainAgentId)
  const { rowCount } = await getPool().query(
    `UPDATE subscription_plans
        SET platform_fee_bps = $3, updated_at = NOW()
      WHERE chain = $1 AND agent_id = $2 AND platform_fee_bps <> $3`,
    [chain, canonicalAgentId, feePercentage]
  )
  return rowCount ?? 0
}

/** Resolve the identity owner of an agent through the manager's identityRegistry. */
async function fetchAgentOwner(contract: ethers.Contract, agentId: number): Promise<string> {
  try {
    const registry = (await contract.identityRegistry()) as string
    const identity = new ethers.Contract(registry, ['function ownerOf(uint256 tokenId) view returns (address)'], contract.runner)
    return (await identity.ownerOf(agentId)) as string
  } catch {
    return ethers.ZeroAddress
  }
}

/**
 * Backfill the subscription_plans table from PlanCreated history (runs once on boot).
 *
 * 与 `syncSubscriptionHistory` 同口径：单次大跨度 `eth_getLogs` 会被 Keel 上游
 * 以 `limit exceeded` / 503 拒绝，旧实现 `.catch(() => [])` 会把它吞成「0 条」，
 * 因此必须分块 + 背压，并把失败显式打出来。
 */
export async function syncPlanHistory(): Promise<number> {
  if (!indexerOwner()) return 0
  let total = 0
  for (const chain of MARKET_CHAINS) {
    if (!chainConfigured(chain)) continue

    const provider = chainProvider(chain)
    const contract = new ethers.Contract(CHAINS[chain].subscriptionManager, SUBSCRIPTION_ABI, provider)
    const fromBlock = CHAINS[chain].plansSyncFromBlock

    let head: number
    try {
      head = await getSharedBlockNumber(chain, () => provider.getBlockNumber())
    } catch (err) {
      console.error(`[agent-indexer] plan history head failed [${chain}]:`, (err as Error).message)
      continue
    }
    const latest = Math.max(fromBlock, head - POLL_HEAD_LAG)

    const savedCursor = await readIndexerCursor(PLAN_HISTORY_CURSOR, chain)
    const startBlock = savedCursor !== null ? Math.max(savedCursor + 1, fromBlock) : fromBlock
    if (startBlock > latest) {
      console.log(`[agent-indexer] Plan history sync [${chain}]: up to date at block ${savedCursor}`)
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
          contract.queryFilter(contract.filters.PlanCreated(), a, b) as Promise<ethers.Log[]>
        )
      } catch (err) {
        // 失败即停：游标停在最后成功的块，下次启动从该处续扫（不静默留缺口）。
        failedAt = from
        console.warn(
          `[agent-indexer] plan history paused [${chain}] at ${from}: ${(err as Error).message.slice(0, 200)}`
        )
        break
      }
      logs.push(...(chunk as ethers.EventLog[]))
      scannedTo = to
      // 持久化游标：后续启动只补新区块，不再重扫「部署块 → 链头」的百万级区间。
      await advanceIndexerCursor(PLAN_HISTORY_CURSOR, chain, to)
      await new Promise((r) => setTimeout(r, HISTORY_BACKFILL_DELAY_MS))
    }
    if (logs.length === 0) {
      console.log(
        `[agent-indexer] Plan history sync [${chain}]: 0 logs (scanned ${startBlock}-${scannedTo}` +
          `${failedAt !== null ? `, paused at ${failedAt}` : ''})`
      )
      continue
    }

    const results = await Promise.allSettled(
      logs.map((log) => fetchAndUpsertPlan(Number(log.args.planId), contract, chain))
    )
    const ok = results.filter(r => r.status === 'fulfilled' && r.value).length
    results
      .filter((r): r is PromiseRejectedResult => r.status === 'rejected')
      .slice(0, 3)
      .forEach((r) => console.warn(`[agent-indexer] plan upsert failed [${chain}]: ${String(r.reason).slice(0, 200)}`))
    total += ok
    console.log(
      `[agent-indexer] Plan history sync [${chain}]: ${ok}/${logs.length} plans (scanned ${startBlock}-${scannedTo}` +
        `${failedAt !== null ? `, paused at ${failedAt}` : ''})`
    )
  }
  return total
}
