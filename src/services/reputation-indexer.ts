// ---------------------------------------------------------------------------
// Actora Gateway — 官方信誉事件索引器（P3）
// ---------------------------------------------------------------------------
// 数据源：官方 canonical ReputationRegistry（三链同址）。
//   · NewFeedback      → upsert reputation_feedback（主键 chain, tx_hash, log_index）
//   · FeedbackRevoked  → 对应 (chain, agent_id, client_address, feedback_index) 置 revoked
//
// 游标：indexer_cursors(name='reputation-feedback', chain)，每轮最多扫 5000 块。
// 起始块：有游标 → last_block + 1；无游标 → CHAINS[chain].reputationSyncFromBlock；
//         该值为 0 时以「当前最新块」为起点（避免从 genesis 扫全链）。
//
// 白名单快照：可信 clients = {PaymentReputationOracle} ∪ {tag1/tag2 含
// 'payment-settlement' 的 client（付款方）}；每日最多写一次（同日已有快照则跳过），
// version = 该链当前最大 version + 1。
//
// 注意：本模块不从 index.ts 自动启动，由部署侧显式调用 startReputationIndexer()。
// ---------------------------------------------------------------------------

import { getPool } from '../lib/db'
import { isPrimaryInstance } from '../lib/instance'
import { MARKET_CHAINS } from './chain-config'
import type { ChainKey } from './chain-config'
import {
  getFeedbackRevokedLogs,
  getLatestReputationBlock,
  getNewFeedbackLogs,
  oracleAddressFor,
  reputationSyncFromBlockFor,
} from './reputation-chain'

const CURSOR_NAME = 'reputation-feedback'
const MAX_BLOCKS_PER_RUN = 5000

export interface ReputationIndexerResult {
  chain: ChainKey
  fromBlock: number
  toBlock: number
  inserted: number
  revoked: number
  /** true = 已追平最新块（本轮未扫新区块）。 */
  upToDate: boolean
}

// ── 游标 ────────────────────────────────────────────────────────────────────

async function readCursor(chain: ChainKey): Promise<number | null> {
  const { rows } = await getPool().query(
    `SELECT last_block FROM indexer_cursors WHERE name = $1 AND chain = $2`,
    [CURSOR_NAME, chain],
  )
  if (rows.length === 0) return null
  return Number(rows[0].last_block)
}

async function writeCursor(chain: ChainKey, block: number): Promise<void> {
  await getPool().query(
    `INSERT INTO indexer_cursors (name, chain, last_block, updated_at)
     VALUES ($1, $2, $3, NOW())
     ON CONFLICT (name, chain) DO UPDATE SET
       last_block = GREATEST(indexer_cursors.last_block, EXCLUDED.last_block),
       updated_at = NOW()`,
    [CURSOR_NAME, chain, block],
  )
}

// ── 落库 ────────────────────────────────────────────────────────────────────

async function upsertFeedback(chain: ChainKey, log: Awaited<ReturnType<typeof getNewFeedbackLogs>>[number]): Promise<void> {
  await getPool().query(
    `INSERT INTO reputation_feedback
       (chain, agent_id, client_address, feedback_index, value, value_decimals,
        tag1, tag2, endpoint, feedback_uri, feedback_hash, revoked,
        block_number, tx_hash, log_index)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,FALSE,$12,$13,$14)
     ON CONFLICT (chain, tx_hash, log_index) DO UPDATE SET
       agent_id = EXCLUDED.agent_id,
       client_address = EXCLUDED.client_address,
       feedback_index = EXCLUDED.feedback_index,
       value = EXCLUDED.value,
       value_decimals = EXCLUDED.value_decimals,
       tag1 = EXCLUDED.tag1,
       tag2 = EXCLUDED.tag2,
       endpoint = EXCLUDED.endpoint,
       feedback_uri = EXCLUDED.feedback_uri,
       feedback_hash = EXCLUDED.feedback_hash,
       block_number = EXCLUDED.block_number`,
    [
      chain,
      log.agentId,
      log.clientAddress,
      log.feedbackIndex,
      log.value,
      log.valueDecimals,
      log.tag1,
      log.tag2,
      log.endpoint,
      log.feedbackUri,
      log.feedbackHash,
      log.blockNumber,
      log.txHash,
      log.logIndex,
    ],
  )
}

/** FeedbackRevoked 事件只带 (agentId, clientAddress, feedbackIndex)，按该三元组置位。 */
async function markRevoked(
  chain: ChainKey,
  log: Awaited<ReturnType<typeof getFeedbackRevokedLogs>>[number],
): Promise<number> {
  const r = await getPool().query(
    `UPDATE reputation_feedback SET revoked = TRUE
      WHERE chain = $1 AND agent_id = $2
        AND LOWER(client_address) = LOWER($3) AND feedback_index = $4`,
    [chain, log.agentId, log.clientAddress, log.feedbackIndex],
  )
  return r.rowCount ?? 0
}

// ── 单轮扫描 ───────────────────────────────────────────────────────────────

export async function runReputationIndexerOnce(chain: ChainKey): Promise<ReputationIndexerResult> {
  const latest = await getLatestReputationBlock(chain)
  const cursor = await readCursor(chain)
  const configuredFrom = reputationSyncFromBlockFor(chain)

  // 无游标：配置了起始块就从该块开始；否则以最新块为起点（不扫 genesis）。
  const fromBlock = cursor !== null
    ? cursor + 1
    : configuredFrom > 0
      ? configuredFrom
      : latest

  if (fromBlock > latest) {
    return { chain, fromBlock, toBlock: latest, inserted: 0, revoked: 0, upToDate: true }
  }

  const toBlock = Math.min(latest, fromBlock + MAX_BLOCKS_PER_RUN - 1)

  const [newLogs, revokedLogs] = await Promise.all([
    getNewFeedbackLogs(chain, fromBlock, toBlock),
    getFeedbackRevokedLogs(chain, fromBlock, toBlock),
  ])

  for (const log of newLogs) await upsertFeedback(chain, log)
  let revoked = 0
  for (const log of revokedLogs) revoked += await markRevoked(chain, log)

  await writeCursor(chain, toBlock)

  return { chain, fromBlock, toBlock, inserted: newLogs.length, revoked, upToDate: toBlock >= latest }
}

// ── 白名单快照 ─────────────────────────────────────────────────────────────

export interface WhitelistSnapshotResult {
  chain: ChainKey
  /** true = 当日已有快照，本次未写。 */
  skipped: boolean
  version: number | null
  clients: string[]
}

/**
 * 刷新可信 client 白名单快照。
 *   clients = {Oracle} ∪ {reputation_feedback 中 tag1/tag2 含 'payment-settlement'
 *             且未撤销的 client}（地址统一小写去重）。
 * 同一天已有快照 → 跳过；否则 version = max(version)+1 并写入。
 */
export async function refreshWhitelistSnapshot(chain: ChainKey): Promise<WhitelistSnapshotResult> {
  const pool = getPool()

  const existing = await pool.query(
    `SELECT id FROM reputation_whitelist_snapshots
      WHERE chain = $1 AND created_at >= date_trunc('day', NOW())
      LIMIT 1`,
    [chain],
  )
  if (existing.rows.length > 0) {
    return { chain, skipped: true, version: null, clients: [] }
  }

  const oracle = oracleAddressFor(chain).trim().toLowerCase()
  const { rows } = await pool.query(
    `SELECT DISTINCT LOWER(client_address) AS client
       FROM reputation_feedback
      WHERE chain = $1
        AND revoked = FALSE
        AND (tag1 ILIKE '%payment-settlement%' OR tag2 ILIKE '%payment-settlement%')`,
    [chain],
  )

  const clients = [...new Set([
    ...(oracle ? [oracle] : []),
    ...rows.map((r: { client: string }) => String(r.client).toLowerCase()),
  ])].filter(Boolean)

  const inserted = await pool.query(
    `INSERT INTO reputation_whitelist_snapshots (chain, version, clients)
     SELECT $1::varchar(16), COALESCE(MAX(version), 0) + 1, $2::jsonb
       FROM reputation_whitelist_snapshots WHERE chain = $1
     RETURNING version`,
    [chain, JSON.stringify(clients)],
  )

  const version = Number(inserted.rows[0]?.version ?? 0) || null
  return { chain, skipped: false, version, clients }
}

// ── 定时任务（默认 300s，0 关闭） ───────────────────────────────────────────

let timer: NodeJS.Timeout | null = null

async function tick(): Promise<void> {
  for (const chain of MARKET_CHAINS) {
    try {
      const r = await runReputationIndexerOnce(chain)
      if (!r.upToDate) {
        console.log(`[reputation-indexer] ${chain} ${r.fromBlock}-${r.toBlock}: +${r.inserted} feedback, ${r.revoked} revoked`)
      }
    } catch (err) {
      // 失败只记日志，等下一轮；单链失败不影响其它链。
      console.error(`[reputation-indexer] scan failed (${chain}):`, (err as Error).message)
    }
    try {
      await refreshWhitelistSnapshot(chain)
    } catch (err) {
      console.error(`[reputation-indexer] whitelist snapshot failed (${chain}):`, (err as Error).message)
    }
  }
}

/**
 * 启动定时索引。REPUTATION_INDEXER_INTERVAL_SEC 默认 300，<=0 关闭。
 * 返回定时器（关闭时可 clearInterval）；未启动返回 null。
 */
export function startReputationIndexer(): NodeJS.Timeout | null {
  if (!isPrimaryInstance()) {
    console.log('[reputation-indexer] skipped on this worker (NODE_APP_INSTANCE=' + process.env.NODE_APP_INSTANCE + ')')
    return null
  }
  const sec = Number(process.env.REPUTATION_INDEXER_INTERVAL_SEC ?? 300)
  if (!Number.isFinite(sec) || sec <= 0) {
    console.log('[reputation-indexer] disabled (REPUTATION_INDEXER_INTERVAL_SEC <= 0)')
    return null
  }
  if (timer) return timer

  void tick()
  timer = setInterval(() => void tick(), sec * 1000)
  // 不阻止进程退出（网关其它定时器常驻，这里只是避免测试/脚本挂住）。
  timer.unref?.()
  console.log(`[reputation-indexer] started (interval=${sec}s)`)
  return timer
}
