// ---------------------------------------------------------------------------
// Actora Gateway — Agent 收款地址解析（payout_address）
// ---------------------------------------------------------------------------
// 按次付费的收款方以 `agents.payout_address` 为准：**钱直接进开发者**，平台
// 不经手、不代收、不做二次出金。
//
//   - 已配置（且是合法 EVM 地址）→ 402 challenge 的 payTo 用该地址
//   - 未配置                   → 返回 null，调用方必须 **不生成 402**，
//                                直接 409 PAYOUT_NOT_CONFIGURED
//
// 迁移 062 已把存量链上 agent 的 payout_address 回填为 owner；索引器在插入新
// agent 时同样以 owner 作为初始值，且不会覆盖开发者已自定义的地址。
// ---------------------------------------------------------------------------

import { getPool } from '../lib/db'
import { isEvmAddress } from '../lib/address'
import { config } from '../config'
import type { AgentPayeePort } from '../shared/contracts'
import { log } from './chain-data-reader'

export interface AgentPayout {
  payTo: string
  /** 'configured' = 开发者显式配置；'owner' = 索引器按 owner 初始化 / 迁移回填。 */
  source: 'configured' | 'owner'
}

/** 收款方来源：链上 agent 只有前两种；'platform' 仅用于自营（负 ID）agent。 */
export interface AgentPayee {
  payTo: string
  source: 'configured' | 'owner' | 'platform'
}

const CACHE_TTL_MS = 60_000
const cache = new Map<string, { at: number; payout: AgentPayout | null }>()

/** 收款地址变更（开发者改地址 / 重新索引）后清缓存。 */
export function clearAgentPayoutCache(agentId?: number, chain?: string): void {
  if (agentId === undefined) {
    cache.clear()
    return
  }
  for (const key of cache.keys()) {
    const [c, id] = key.split(':')
    if (Number(id) !== agentId) continue
    if (chain && c !== chain) continue
    cache.delete(key)
  }
}

/**
 * 解析某 agent 在指定链上的按次收款地址。
 * @returns null 表示未配置 / 地址非法 / agent 不存在 —— 调用方须拒绝收费。
 */
export async function resolveAgentPayout(agentId: number, chain: string): Promise<AgentPayout | null> {
  const key = `${chain}:${agentId}`
  const hit = cache.get(key)
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.payout

  let payout: AgentPayout | null = null
  try {
    const { rows } = await getPool().query(
      'SELECT payout_address, owner FROM agents WHERE chain = $1 AND id = $2',
      [chain, agentId],
    )
    const row = rows[0] as { payout_address: string | null; owner: string | null } | undefined
    const configured = row?.payout_address ?? null
    const owner = row?.owner ?? null
    if (configured && isEvmAddress(configured)) {
      payout = { payTo: configured.toLowerCase(), source: configured.toLowerCase() === (owner ?? '').toLowerCase() ? 'owner' : 'configured' }
    } else if (configured) {
      log.warn(`agent #${agentId} (${chain}) payout_address 非法，按未配置处理：${configured}`)
    }
  } catch (err) {
    log.warn(`resolveAgentPayout failed (agent=${agentId} chain=${chain}): ${(err as Error).message}`)
  }

  cache.set(key, { at: Date.now(), payout })
  return payout
}

/**
 * 按「付费方」语义解析收款地址（按次 402 与订阅 x402 共用）：
 *   - 链上 agent → `agents.payout_address`（未配置 = null，调用方须拒绝收费）
 *   - 自营（central，负 ID）→ 优先其 `chain='central'` 行的 payout_address，
 *     未配置则回落平台收款钱包 `X402_PAY_TO`。**这是平台卖自己产品的收入**，
 *     不属于「代收他人资金」，因此允许回落。
 */
export async function resolveAgentPayee(agentId: number, chain: string): Promise<AgentPayee | null> {
  if (agentId >= 0) return resolveAgentPayout(agentId, chain)

  const own = await resolveAgentPayout(agentId, 'central')
  if (own) return own

  const platform = (config.x402PayTo || '').toLowerCase()
  if (!isEvmAddress(platform)) return null
  return { payTo: platform, source: 'platform' }
}

/**
 * 跨域端口实现（G2 → G4）：只做转调，地址校验 / platform 回落 / 缓存语义
 * 全在 resolveAgentPayee 内，保持不变。G2 自身路由继续直接调用上面的函数。
 */
export const agentPayeePort: AgentPayeePort = { payee: resolveAgentPayee }
