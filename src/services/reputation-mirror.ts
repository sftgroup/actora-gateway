// ---------------------------------------------------------------------------
// Actora Gateway — P4.3 信誉镜像调度（PaymentReputationOracle → canonical）
// ---------------------------------------------------------------------------
// 口径（与 services/reputation-lens.ts 一致）：
//   Oracle `getPaymentReputation(agentId)` 返回 weight 为 WAD（1e18 = 满分 1），
//   透镜 O = min(1, weight / 1e18)。
//
// 镜像走 **Oracle 合约自身** 的 `mirrorToRegistry(agentId)`（contracts/src/
// erc8004-extensions/PaymentReputationOracle.sol:314）：
//   - 合约内部 `scaled = weight / WAD`，调用官方 registry
//     `giveFeedback(agentId, int128(scaled), 0, 'payment-settlement', '', '', '', 0)`；
//   - 因此链上 feedback 的 client = **Oracle 合约地址**，
//     `getSummary([oracle], 'payment-settlement','')` 与 Oracle 视图同口径。
//   - 合约函数无访问控制，平台 writer 只负责发交易与付 gas。
//
// 触发：
//   * P4.2 submitSettlement 成功后异步调用 mirrorSubmission()；
//   * startReputationMirror() 定时补偿（REPUTATION_MIRROR_INTERVAL_SEC，默认 300，
//     0 关闭；timer.unref()），扫 status IN ('submitted','mirror_failed') 的行重试。
//   失败 → reputation_submissions.status='mirror_failed' + error，下轮继续重试。
//
// 去重：`mirrorToRegistry` 写入的是**聚合快照**（不是增量），同一 agent 在
//   (weight, settledCount) 未变化时重复调用会产生重复 feedback。故用
//   `reputation_mirrors(chain, agent_id)` 记录最近一次镜像的权重与笔数，未变化则跳过。
// ---------------------------------------------------------------------------

import { createWalletClient, type Address, type Hex } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { config } from '../config'
import { getPool } from '../lib/db'
import { isPrimaryInstance } from '../lib/instance'
import { CHAINS, normalizeChain, rpcTransport, type ChainKey } from './chain-config'
import { log } from './chain-data-reader'
import { oracleAddressFor, PAYMENT_REPUTATION_ORACLE_ABI, readOracleReputation } from './reputation-chain'

export const MIRROR_TAG1 = 'payment-settlement'
const MAX_ROWS_PER_PASS = 50

export type MirrorStatus = 'mirrored' | 'mirror_failed' | 'skipped'

export interface MirrorResult {
  ok: boolean
  status: MirrorStatus
  reason?: string
  txHash?: string
}

export interface MirrorPassResult {
  checked: number
  mirrored: number
  failed: number
  skipped: number
  results: Array<MirrorResult & { chain: string; reference: string; agentId: number }>
}

function writerConfigured(): boolean {
  return /^0x[0-9a-fA-F]{64}$/.test(config.settlementWriterPrivateKey)
}

async function markMirror(
  chain: ChainKey,
  reference: string,
  status: 'mirrored' | 'mirror_failed',
  error: string | null,
  txHash?: string,
): Promise<void> {
  try {
    await getPool().query(
      `UPDATE reputation_submissions
          SET status = $3, error = $4, mirror_tx_hash = COALESCE($5, mirror_tx_hash), updated_at = NOW()
        WHERE chain = $1 AND reference = $2`,
      [chain, reference, status, error, txHash ?? null],
    )
  } catch (err) {
    log.error(`[reputation-mirror] DB update failed (${chain}/${reference}): ${(err as Error).message}`)
  }
}

/** 该 agent 最近一次已镜像的聚合快照（无记录 → null）。 */
async function lastMirror(chain: ChainKey, agentId: number): Promise<{ weight: string; settledCount: string } | null> {
  try {
    const { rows } = await getPool().query(
      `SELECT weight, settled_count FROM reputation_mirrors WHERE chain = $1 AND agent_id = $2 LIMIT 1`,
      [chain, agentId],
    )
    const row = (rows as Array<{ weight: string; settled_count: string }>)[0]
    return row ? { weight: String(row.weight), settledCount: String(row.settled_count) } : null
  } catch (err) {
    // 表未建（迁移未执行）时按「无记录」处理，不阻塞镜像。
    log.warn(`[reputation-mirror] lastMirror(${chain}#${agentId}) failed: ${(err as Error).message}`)
    return null
  }
}

async function recordMirror(chain: ChainKey, agentId: number, weight: bigint, settledCount: bigint, txHash: string): Promise<void> {
  try {
    await getPool().query(
      `INSERT INTO reputation_mirrors (chain, agent_id, weight, settled_count, tx_hash, mirrored_at)
       VALUES ($1, $2, $3, $4, $5, NOW())
       ON CONFLICT (chain, agent_id) DO UPDATE
         SET weight = EXCLUDED.weight, settled_count = EXCLUDED.settled_count,
             tx_hash = EXCLUDED.tx_hash, mirrored_at = NOW()`,
      [chain, agentId, weight.toString(), settledCount.toString(), txHash],
    )
  } catch (err) {
    log.warn(`[reputation-mirror] recordMirror(${chain}#${agentId}) failed: ${(err as Error).message}`)
  }
}

function failure(chain: ChainKey, reference: string, reason: string): Promise<MirrorResult> {
  return markMirror(chain, reference, 'mirror_failed', reason).then(() => ({
    ok: false,
    status: 'mirror_failed' as const,
    reason,
  }))
}

/** 同进程内去重：提交后触发与定时补偿可能同时命中同一行，避免重复发交易。 */
const inflight = new Set<string>()

/**
 * 把某 agent 的聚合信誉镜像写入官方 ReputationRegistry（经 Oracle 合约）。
 * 不抛错：所有失败都落库为 mirror_failed 并作为结果返回。
 */
export async function mirrorSubmission(input: {
  chain: ChainKey
  agentId: number
  reference: string
}): Promise<MirrorResult> {
  const key = `${input.chain}:${input.agentId}`
  if (inflight.has(key)) return { ok: false, status: 'skipped', reason: 'in_flight' }
  inflight.add(key)
  try {
    return await mirrorSubmissionOnce(input)
  } finally {
    inflight.delete(key)
  }
}

async function mirrorSubmissionOnce(input: {
  chain: ChainKey
  agentId: number
  reference: string
}): Promise<MirrorResult> {
  const { chain, agentId, reference } = input

  if (!writerConfigured()) {
    return { ok: false, status: 'skipped', reason: 'writer_not_configured' }
  }
  const oracle = oracleAddressFor(chain)
  if (!/^0x[0-9a-fA-F]{40}$/.test(oracle)) {
    return { ok: false, status: 'skipped', reason: 'oracle_not_configured' }
  }

  const reputation = await readOracleReputation(chain, agentId)
  if (!reputation) {
    return failure(chain, reference, 'oracle_unreadable')
  }
  if (reputation.weight <= 0n) {
    return failure(chain, reference, 'nothing_to_mirror')
  }

  // 聚合快照未变化 → 不重复写（避免 getSummary 重复累加）。
  const previous = await lastMirror(chain, agentId)
  if (previous && previous.weight === reputation.weight.toString() && previous.settledCount === reputation.settledCount.toString()) {
    await markMirror(chain, reference, 'mirrored', null)
    return { ok: true, status: 'mirrored', reason: 'unchanged' }
  }

  const info = CHAINS[chain]
  const chainObj = {
    id: info.chainId,
    name: chain,
    nativeCurrency: { name: 'Native', symbol: 'NATIVE', decimals: 18 },
    rpcUrls: { default: { http: [info.rpcUrl] } },
  }

  try {
    const account = privateKeyToAccount(config.settlementWriterPrivateKey as Hex)
    const wallet = createWalletClient({ chain: chainObj as any, transport: rpcTransport(chain) })
    const txHash = await wallet.writeContract({
      chain: chainObj as any,
      account,
      address: oracle as Address,
      abi: PAYMENT_REPUTATION_ORACLE_ABI,
      functionName: 'mirrorToRegistry',
      args: [BigInt(agentId)],
    })
    await recordMirror(chain, agentId, reputation.weight, reputation.settledCount, txHash)
    await markMirror(chain, reference, 'mirrored', null, txHash)
    log.info(
      `[reputation-mirror] ${chain}/${reference} agent=${agentId} weight=${reputation.weight} ` +
        `settled=${reputation.settledCount} oracle=${oracle} tx=${txHash}`,
    )
    return { ok: true, status: 'mirrored', txHash }
  } catch (err) {
    const message = (err as Error).message ?? String(err)
    log.error(`[reputation-mirror] ${chain}/${reference} failed: ${message}`)
    return failure(chain, reference, message.slice(0, 1000))
  }
}

/** 补偿扫描：submitted / mirror_failed 且链上已提交（tx_hash 非空）的行。 */
export async function runReputationMirrorPass(): Promise<MirrorPassResult> {
  const result: MirrorPassResult = { checked: 0, mirrored: 0, failed: 0, skipped: 0, results: [] }

  if (!writerConfigured()) {
    log.warn('[reputation-mirror] SETTLEMENT_WRITER_PRIVATE_KEY not configured, skip pass')
    return result
  }

  const { rows } = await getPool().query(
    `SELECT chain, agent_id, reference
       FROM reputation_submissions
      WHERE status IN ('submitted', 'mirror_failed') AND tx_hash IS NOT NULL
      ORDER BY submitted_at ASC
      LIMIT $1`,
    [MAX_ROWS_PER_PASS],
  )

  for (const row of rows as Array<{ chain: string; agent_id: string | number; reference: string }>) {
    const chain = normalizeChain(row.chain)
    if (!chain) {
      result.skipped++
      result.results.push({
        ok: false,
        status: 'skipped',
        reason: 'invalid_chain',
        chain: String(row.chain),
        reference: String(row.reference),
        agentId: Number(row.agent_id),
      })
      continue
    }
    const agentId = Number(row.agent_id)
    const reference = String(row.reference)
    result.checked++
    const r = await mirrorSubmission({ chain, agentId, reference })
    if (r.status === 'mirrored') result.mirrored++
    else if (r.status === 'mirror_failed') result.failed++
    else result.skipped++
    result.results.push({ ...r, chain, reference, agentId })
  }

  return result
}

let timer: NodeJS.Timeout | null = null

/**
 * 启动镜像补偿任务。REPUTATION_MIRROR_INTERVAL_SEC 默认 300，<=0 关闭。
 * 返回定时器（便于停止/测试）；关闭返回 null。
 */
export function startReputationMirror(): NodeJS.Timeout | null {
  if (!isPrimaryInstance()) {
    console.log('[reputation-mirror] skipped on this worker (NODE_APP_INSTANCE=' + process.env.NODE_APP_INSTANCE + ')')
    return null
  }
  const raw = process.env.REPUTATION_MIRROR_INTERVAL_SEC
  const sec = raw === undefined || raw === '' ? 300 : Number(raw)
  if (!Number.isFinite(sec) || sec <= 0) {
    console.log('[reputation-mirror] disabled (REPUTATION_MIRROR_INTERVAL_SEC <= 0)')
    return null
  }
  if (timer) return timer

  void runReputationMirrorPass().catch((err) =>
    log.error(`[reputation-mirror] initial pass failed: ${(err as Error).message}`),
  )
  timer = setInterval(() => {
    void runReputationMirrorPass().catch((err) =>
      log.error(`[reputation-mirror] pass failed: ${(err as Error).message}`),
    )
  }, sec * 1000)
  timer.unref?.()
  console.log(`[reputation-mirror] started (interval=${sec}s)`)
  return timer
}

export function stopReputationMirror(): void {
  if (timer) {
    clearInterval(timer)
    timer = null
    console.log('[reputation-mirror] stopped')
  }
}
