// ---------------------------------------------------------------------------
// Actora Gateway — Unified subscription access (chain OR fiat/x402)
// ---------------------------------------------------------------------------
// Subscription gateways sit on three rails:
//   1. on-chain  — SubscriptionManager v3 (native / whitelisted ERC-20, no escrow)
//   2. fiat      — Stripe billing mirrored into fiat_subscriptions (provider='stripe')
//   3. x402      — period payment verified into fiat_subscriptions (provider='x402')
// This helper is the single access check used by gateways (chain API, MCP tools).
// It delegates to the generic @0xinfrax/payments engine with the host-injected
// default composer (accessComposer) — "off-chain fiat/x402 first, then on-chain".
// ---------------------------------------------------------------------------

import type { ChainKey } from './chain-config'
import { log } from './chain-data-reader'
import { paymentAccessPort } from '../shared/contracts'
import type { SubscriptionAccessPort } from '../shared/contracts'

/**
 * Whether a wallet currently has subscription access to an agent.
 * PC-1/AX-5: 走引擎默认组合器（offchain fiat/x402 优先，再链上合约），
 * 宿主仅注入子判定来源（accessComposer）。
 *
 * 进程内缓存：A2A Worker 每轮 ReAct 都会经 MCP 工具查一次访问权，
 * Keel 的 ETH/Base 上游只有 60 rpm，未缓存时会瞬间打满。
 *  - 命中 true 缓存 30s；命中 false 缓存 5s（购买后最多 5s 生效，避免长时间误拒）。
 *  - 同一 key 的并发请求合并为一次（in-flight dedupe）。
 */
const TTL_POSITIVE_MS = 30_000
const TTL_NEGATIVE_MS = 5_000
const MAX_CACHE_ENTRIES = 5_000

interface AccessCacheEntry { value: boolean; expiresAt: number }

const accessCache = new Map<string, AccessCacheEntry>()
const accessInflight = new Map<string, Promise<boolean>>()

function cacheKey(subscriber: string, agentId: number, chain: ChainKey): string {
  return `${chain}:${subscriber.toLowerCase()}:${agentId}`
}

function remember(key: string, value: boolean): void {
  if (accessCache.size >= MAX_CACHE_ENTRIES) {
    const oldest = accessCache.keys().next().value
    if (oldest !== undefined) accessCache.delete(oldest)
  }
  accessCache.set(key, { value, expiresAt: Date.now() + (value ? TTL_POSITIVE_MS : TTL_NEGATIVE_MS) })
}

export async function hasSubscriptionAccess(
  subscriber: string,
  agentId: number,
  chain: ChainKey = 'bsc',
): Promise<boolean> {
  const key = cacheKey(subscriber, agentId, chain)
  const hit = accessCache.get(key)
  if (hit && hit.expiresAt > Date.now()) return hit.value

  const pending = accessInflight.get(key)
  if (pending) return pending

  const task = (async () => {
    try {
      const ok = await paymentAccessPort().resolveAccess(subscriber, agentId, chain)
      remember(key, ok)
      return ok
    } catch (err) {
      log.warn(`hasSubscriptionAccess failed: ${(err as Error).message}`)
      // 失败不缓存，下一轮重试。
      return false
    } finally {
      accessInflight.delete(key)
    }
  })()

  accessInflight.set(key, task)
  return task
}

// ── P3-3b 序1：端口实现对象（仅供组合根装配） ─────────────────────────────
// chain 缺省（?? 'bsc' 语义）与 30s/5s 缓存、in-flight 去重全留在实现侧。
export const subscriptionAccessPort: SubscriptionAccessPort = { hasSubscriptionAccess }
