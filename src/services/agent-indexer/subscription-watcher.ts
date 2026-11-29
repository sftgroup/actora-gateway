// ---------------------------------------------------------------------------
// Actora Gateway — Agent Indexer / SubscriptionManager lifecycle watcher
// ---------------------------------------------------------------------------

import { ethers } from 'ethers'
import { CHAINS, MARKET_CHAINS } from '../chain-config'
import { chainConfigured, chainProvider } from './chain'
import { SUBSCRIPTION_DETAIL_ABI } from './abi'
import { LOW_FREQ_POLL_INTERVAL_MS } from './logs'
import { indexerOwner } from './runtime'
import { startLogPoller } from './poller'
import { fetchAndUpsertSubscription } from './subscriptions'

/** Watch SubscriptionManager lifecycle events on all market chains → keep chain_subscriptions fresh. */
export function startSubscriptionSyncWatchers(): void {
  if (!indexerOwner()) return
  for (const chain of MARKET_CHAINS) {
    if (!chainConfigured(chain)) {
      console.warn(`[agent-indexer] ${chain} not configured yet — subscription watcher skipped`)
      continue
    }

    const provider = chainProvider(chain)
    const contract = new ethers.Contract(CHAINS[chain].subscriptionManager, SUBSCRIPTION_DETAIL_ABI, provider)

    // Fresh subscribe / renewal → full detail read (reflects status at read time).
    const resync = (subscriptionId: number) => {
      fetchAndUpsertSubscription(subscriptionId, contract, chain).then(ok => {
        if (!ok) console.warn(`[agent-indexer] subscription sync returned nothing for #${subscriptionId} on ${chain}`)
      }).catch(err =>
        console.error(`[agent-indexer] subscription sync failed for #${subscriptionId} on ${chain}:`, err.message)
      )
    }

    // 三种生命周期事件合并为一次 eth_getLogs（OR topics），每链每轮只发一次请求。
    startLogPoller({
      label: `subscriptions [${chain}]`,
      chain,
      provider,
      contract,
      filter: [
        contract.filters.SubscriptionCreated(),
        contract.filters.SubscriptionRenewed(),
        contract.filters.SubscriptionCancelled(),
      ],
      intervalMs: LOW_FREQ_POLL_INTERVAL_MS,
      onLog: (log) => resync(Number(log.args.subscriptionId)),
    })

    console.log(`[agent-indexer] Subscription sync watcher started for ${chain}`)
  }
}
