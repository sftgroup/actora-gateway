// ---------------------------------------------------------------------------
// Actora Gateway — Unified subscription access (chain OR fiat/x402)
// ---------------------------------------------------------------------------
// Subscription gateways sit on three rails:
//   1. on-chain  — SubscriptionManager (native / ERC20, escrow)
//   2. fiat      — Stripe billing mirrored into fiat_subscriptions (provider='stripe')
//   3. x402      — period payment verified into fiat_subscriptions (provider='x402')
// This helper is the single access check used by gateways (chain API, MCP tools).
// It delegates to the generic @0xinfrax/payments engine with the host-injected
// default composer (accessComposer) — "off-chain fiat/x402 first, then on-chain".
// ---------------------------------------------------------------------------

import type { ChainKey as PaymentsChainKey } from '@keelcodes/payments'
import type { ChainKey } from './chain-config'
import { paymentsService } from './payments'
import { accessComposer } from './payments-bridge'
import { log } from './chain-data-reader'

/**
 * Whether a wallet currently has subscription access to an agent.
 * PC-1/AX-5: 走引擎默认组合器（offchain fiat/x402 优先，再链上合约），
 * 宿主仅注入子判定来源（accessComposer）。
 */
export async function hasSubscriptionAccess(
  subscriber: string,
  agentId: number,
  chain: ChainKey = 'bsc',
): Promise<boolean> {
  try {
    // 引擎类型仅声明 内部测试链/sepolia；运行时 on-chain 兜底经 chain-config
    // 读取（支持 bsc），故此处做类型收窄——bsc 订阅访问会正确读 BSC 合约。
    return await paymentsService.resolveAccess(subscriber, agentId, {
      chain: chain as PaymentsChainKey,
      composer: accessComposer(chain),
    })
  } catch (err) {
    log.warn(`hasSubscriptionAccess failed: ${(err as Error).message}`)
    return false
  }
}
