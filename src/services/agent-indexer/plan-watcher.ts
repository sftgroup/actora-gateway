// ---------------------------------------------------------------------------
// Actora Gateway — Agent Indexer / SubscriptionManager plan watcher
// ---------------------------------------------------------------------------

import { ethers } from 'ethers'
import { CHAINS, MARKET_CHAINS } from '../chain-config'
import { chainConfigured, chainProvider } from './chain'
import { SUBSCRIPTION_ABI } from './abi'
import { LOW_FREQ_POLL_INTERVAL_MS } from './logs'
import { indexerOwner } from './runtime'
import { startLogPoller } from './poller'
import { fetchAndUpsertPlan, applyPlatformFeeUpdate } from './plans'

/** Watch SubscriptionManager PlanCreated events on all market chains → keep the plans table fresh. */
export function startPlanSyncWatchers(): void {
  // P0-1：pm2 cluster 下只有 0 号实例轮询（与 subscription watcher 同口径）。
  if (!indexerOwner()) {
    console.log('[agent-indexer] non-primary instance — plan watcher skipped')
    return
  }
  for (const chain of MARKET_CHAINS) {
    if (!chainConfigured(chain)) {
      console.warn(`[agent-indexer] ${chain} not configured yet — plan watcher skipped`)
      continue
    }

    const provider = chainProvider(chain)
    const contract = new ethers.Contract(CHAINS[chain].subscriptionManager, SUBSCRIPTION_ABI, provider)

    // PlanCreated / PlatformFeeUpdated 同合约、同轮询节奏，合并成一个 OR topics 的
    // poller：每链每轮只发一次 eth_getLogs（原来是两次），事件类型用 topic0 区分，
    // 处理逻辑与原来完全一致。
    const planCreatedTopic = contract.filters.PlanCreated().fragment.topicHash.toLowerCase()
    const platformFeeTopic = contract.filters.PlatformFeeUpdated().fragment.topicHash.toLowerCase()

    startLogPoller({
      label: `plans [${chain}]`,
      chain,
      provider,
      contract,
      filter: [contract.filters.PlanCreated(), contract.filters.PlatformFeeUpdated()],
      intervalMs: LOW_FREQ_POLL_INTERVAL_MS,
      onLog: (log) => {
        const topic0 = log.topics[0]?.toLowerCase()
        if (topic0 === platformFeeTopic) {
          // 平台费率变更：合约改费率时不重发 PlanCreated，只发 PlatformFeeUpdated。
          // 不监听的话 subscription_plans.platform_fee_bps 会永远停在建 plan 时的旧值
          // （例如费率清零后前端仍显示 2.5%）。
          const agentId = Number(log.args.agentId)
          const newFee = Number(log.args.newFee)
          applyPlatformFeeUpdate(chain, agentId, newFee)
            .then((n) => {
              if (n > 0) {
                console.log(`[agent-indexer] platform fee → ${newFee} bps for agent #${agentId} on ${chain} (${n} plans)`)
              }
            })
            .catch((err) =>
              console.error(`[agent-indexer] platform fee sync failed for agent #${agentId} on ${chain}:`, err.message)
            )
          return
        }
        if (topic0 !== planCreatedTopic) return
        const planId = Number(log.args.planId)
        fetchAndUpsertPlan(planId, contract, chain).then(ok => {
          if (!ok) console.warn(`[agent-indexer] plan sync returned nothing for #${planId} on ${chain}`)
        }).catch(err =>
          console.error(`[agent-indexer] plan sync failed for #${planId} on ${chain}:`, err.message)
        )
      },
    })

    console.log(`[agent-indexer] Plan sync watcher started for ${chain}`)
  }
}
