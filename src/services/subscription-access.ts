// ---------------------------------------------------------------------------
// Actora Gateway — Unified subscription access (chain OR fiat/x402)
// ---------------------------------------------------------------------------
// Subscription gateways sit on three rails:
//   1. on-chain  — SubscriptionManager (native / ERC20, escrow)
//   2. fiat      — Stripe billing mirrored into fiat_subscriptions (provider='stripe')
//   3. x402      — period payment verified into fiat_subscriptions (provider='x402')
// This helper is the single access check used by gateways (chain API, MCP tools).
// It delegates to the generic @0xinfrax/payments engine — the Actora-backed
// PaymentStore implements the "off-chain first, then on-chain" policy.
// ---------------------------------------------------------------------------

import type { ChainKey as PaymentsChainKey } from '@0xinfrax/payments'
import type { ChainKey } from './chain-config'
import { paymentsService } from './payments'
import { log } from './chain-data-reader'

/**
 * Whether a wallet currently has subscription access to an agent.
 * Delegates to the generic engine's resolveAccess (off-chain fiat/x402
 * records first, then the on-chain contract), via the Actora payment store.
 */
export async function hasSubscriptionAccess(
  subscriber: string,
  agentId: number,
  chain: ChainKey = 'oxachain',
): Promise<boolean> {
  try {
    // 引擎类型仅声明 oxachain/sepolia；运行时 on-chain 兜底经 chain-config
    // 读取（支持 bsc），故此处做类型收窄——bsc 订阅访问会正确读 BSC 合约。
    return await paymentsService.resolveAccess(subscriber, agentId, { chain: chain as PaymentsChainKey })
  } catch (err) {
    log.warn(`hasSubscriptionAccess failed: ${(err as Error).message}`)
    return false
  }
}
