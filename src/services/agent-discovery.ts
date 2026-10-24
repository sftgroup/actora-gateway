// ---------------------------------------------------------------------------
// Actora Gateway — Agent Discovery (P2.1)
// ---------------------------------------------------------------------------
// 按链增量扫描官方 ERC-8004 IdentityRegistry 的 Registered 事件，把「有 tokenURI」
// 的 agent 写入候选池 agent_candidates。候选池 ≠ 市场：必须 owner 认领后才可上架。
//
// 约束：
//   - Keel Chain RPC 无 archive，单次最多扫 MAX_BLOCK_SPAN 块；
//   - 游标存 indexer_cursors(name='agent-discovery', chain)，只推进到已扫到的块；
//   - 启动函数不在此自动调用（由 index.ts 统一接线），失败只记日志不崩。
// ---------------------------------------------------------------------------

import { getPool } from '../lib/db'
import { isPrimaryInstance } from '../lib/instance'
import { CHAINS, isCanonicalIdentity } from './chain-config'
import {
  AGENT_CHAIN_KEYS,
  latestBlockNumber,
  readRegisteredEvents,
  type AgentChainKey,
} from './agent-chain'

export const DISCOVERY_CURSOR_NAME = 'agent-discovery'

/** 单轮最大扫描跨度（块）。 */
export const MAX_BLOCK_SPAN = 5000

const log = {
  info: (msg: string) => console.log(`[agent-discovery] ${msg}`),
  warn: (msg: string) => console.warn(`[agent-discovery] ${msg}`),
  error: (msg: string, err?: unknown) => console.error(`[agent-discovery] ${msg}`, err),
}

/**
 * 单链跑一轮增量发现，返回本轮写入/更新的候选数量。
 * 无新块 → 0；游标不前进（避免把「未扫到」误记成「已扫完」）。
 */
export async function runAgentDiscoveryOnce(chain: AgentChainKey): Promise<number> {
  const pool = getPool()
  const latest = await latestBlockNumber(chain)

  const { rows } = await pool.query(
    `SELECT last_block FROM indexer_cursors WHERE name = $1 AND chain = $2`,
    [DISCOVERY_CURSOR_NAME, chain],
  )

  const stored = rows[0]?.last_block
  // 首次运行从该链 IdentityRegistry 的同步起点开始；last_block 记录「已扫到的块」，
  // 因此下一轮从 last_block + 1 开始。
  const fromBlock =
    stored === undefined || stored === null
      ? BigInt(Math.max(0, Number(CHAINS[chain]?.identitySyncFromBlock ?? 0)))
      : BigInt(String(stored)) + 1n

  if (fromBlock > latest) return 0

  let toBlock = fromBlock + BigInt(MAX_BLOCK_SPAN) - 1n
  if (toBlock > latest) toBlock = latest

  const events = await readRegisteredEvents(chain, fromBlock, toBlock)

  let written = 0
  for (const ev of events) {
    // 只收有 tokenURI 的（无参 register() 无元数据，无法生成上架信息）。
    const tokenUri = String(ev.tokenURI ?? '').trim()
    if (!tokenUri) continue
    const agentId = Number(ev.agentId)
    if (!Number.isSafeInteger(agentId) || agentId <= 0 || agentId > 2_147_483_647) continue

    await pool.query(
      `INSERT INTO agent_candidates (chain, agent_id, owner, token_uri, block_number, tx_hash, discovered_at)
       VALUES ($1, $2, $3, $4, $5, $6, NOW())
       ON CONFLICT (chain, agent_id) DO UPDATE
         SET owner = EXCLUDED.owner,
             token_uri = EXCLUDED.token_uri,
             block_number = EXCLUDED.block_number,
             tx_hash = EXCLUDED.tx_hash`,
      [chain, agentId, ev.owner ?? '', tokenUri, ev.blockNumber.toString(), ev.txHash],
    )
    written += 1
  }

  await pool.query(
    `INSERT INTO indexer_cursors (name, chain, last_block, updated_at)
     VALUES ($1, $2, $3, NOW())
     ON CONFLICT (name, chain) DO UPDATE
       SET last_block = EXCLUDED.last_block, updated_at = NOW()`,
    [DISCOVERY_CURSOR_NAME, chain, toBlock.toString()],
  )

  log.info(`chain=${chain} blocks=${fromBlock}..${toBlock} events=${events.length} candidates=${written}`)
  return written
}

let timer: NodeJS.Timeout | null = null

async function runAllChains(): Promise<void> {
  for (const chain of AGENT_CHAIN_KEYS) {
    // canonical 是共享单例：Registered 事件里绝大多数是外部项目的 agent，
    // 纳入候选池既无意义又会瞬间灌入几十万行 —— 该链关闭自动发现。
    if (isCanonicalIdentity(chain)) {
      log.info(`chain=${chain} identity=canonical — discovery skipped`)
      continue
    }
    try {
      await runAgentDiscoveryOnce(chain)
    } catch (err) {
      // 单链失败不影响其它链；下一轮继续。
      log.error(`chain=${chain} 发现失败`, err)
    }
  }
}

/**
 * 启动周期发现器：间隔 AGENT_DISCOVERY_INTERVAL_SEC（默认 300s，0 关闭）。
 * 立即跑一轮，之后 setInterval；返回定时器便于测试 / 优雅退出时清理。
 */
export function startAgentDiscovery(): NodeJS.Timeout | null {
  if (!isPrimaryInstance()) {
    log.info('非 0 号实例，跳过发现器')
    return null
  }
  const raw = process.env.AGENT_DISCOVERY_INTERVAL_SEC
  const intervalSec = raw === undefined || raw === '' ? 300 : Number(raw)
  if (!Number.isFinite(intervalSec) || intervalSec <= 0) {
    log.info('AGENT_DISCOVERY_INTERVAL_SEC=0，发现器未启动')
    return null
  }
  if (timer) return timer

  void runAllChains()
  timer = setInterval(() => {
    void runAllChains()
  }, intervalSec * 1000)
  // 不阻止进程退出（pm2 / 测试环境）。
  timer.unref?.()
  log.info(`发现器已启动：interval=${intervalSec}s chains=${AGENT_CHAIN_KEYS.join(',')}`)
  return timer
}

/** 停止周期发现器（优雅退出 / 单测用）。 */
export function stopAgentDiscovery(): void {
  if (timer) {
    clearInterval(timer)
    timer = null
  }
}
