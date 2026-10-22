#!/usr/bin/env node
// ---------------------------------------------------------------------------
// recompute-reputation.mjs — 信誉透镜复算 / 对账脚本
// ---------------------------------------------------------------------------
// 用法：
//   node scripts/recompute-reputation.mjs --chain=bsc --agent-id=12
//   node scripts/recompute-reputation.mjs --chain bsc --agent-id 12
//   node scripts/recompute-reputation.mjs --all
//
// 环境变量：
//   DATABASE_URL（缺省 postgresql://localhost:5432/actora_gateway）
//   RPC_URL_{BSC,ETHEREUM,BASE}
//   PAYMENT_REPUTATION_ORACLE_{BSC,ETHEREUM,BASE}（空 = 该链未部署）
//
// 公式（必须与 gateway/src/services/reputation-lens.ts 完全一致）：
//   O（客观） = min(1, weight / 1e18)
//              weight = PaymentReputationOracle.getPaymentReputation(agentId)[0]（WAD）
//   S（主观） = mean(value_i / 10^valueDecimals_i) / 100
//              仅统计 revoked=FALSE、client ∈ 最新白名单快照的 feedback；
//              value 按 0–100 分解释，故 /100 归一至 0–1。
//   R（综合） = 0.7 × O + 0.3 × S（四舍五入到 6 位小数）
//
// 对账口径：脚本先从 DB 复算 S，再调用链上 getSummary（clients=白名单，
// tag1/tag2=''）读取同一 agent 的聚合；两者均换算到 0–100 分后比较。
// 不一致（样本数不同或分值差 > 1e-6）→ 退出码 1。
// ---------------------------------------------------------------------------

import pg from 'pg'
import { createPublicClient, http, parseAbi } from 'viem'

const CANONICAL_REPUTATION = '0x8004BAa17C55a88189AE136b182e5fdA19dE9b63'

const REPUTATION_ABI = parseAbi([
  'function getSummary(uint256 agentId, address[] clientAddresses, string tag1, string tag2) view returns (uint64 count, int128 summaryValue, uint8 summaryValueDecimals)',
])

const RPC_URL = {
  bsc: process.env.RPC_URL_BSC || 'https://bsc-rpc.publicnode.com',
  ethereum: process.env.RPC_URL_ETHEREUM || 'https://ethereum-rpc.publicnode.com',
  base: process.env.RPC_URL_BASE || 'https://base-rpc.publicnode.com',
}

// ── 参数解析 ────────────────────────────────────────────────────────────────

function parseArgs(argv) {
  const out = { chain: 'bsc', agentId: null, all: false }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    const eq = arg.indexOf('=')
    const key = eq >= 0 ? arg.slice(0, eq) : arg
    const val = eq >= 0 ? arg.slice(eq + 1) : undefined
    if (key === '--chain') out.chain = val ?? argv[++i]
    else if (key === '--agent-id') out.agentId = Number(val ?? argv[++i])
    else if (key === '--all') out.all = true
    else if (key === '--help' || key === '-h') out.help = true
    else if (arg.trim()) {
      console.error(`unknown argument: ${arg}`)
      process.exit(2)
    }
  }
  return out
}

function usage() {
  console.log(`usage: node scripts/recompute-reputation.mjs --chain=<bsc|ethereum|base> --agent-id=<id>
       node scripts/recompute-reputation.mjs --all`)
}

// ── 主观分（与 reputation-lens.ts 同公式） ─────────────────────────────────

function parseClients(raw) {
  let arr = raw
  if (typeof arr === 'string') {
    try { arr = JSON.parse(arr) } catch { arr = [] }
  }
  return Array.isArray(arr) ? arr.map((v) => String(v).toLowerCase()).filter(Boolean) : []
}

function normalizeScore(value, decimals) {
  const d = Math.max(0, Math.min(18, Number(decimals) || 0))
  return (Number(value) / 10 ** d) / 100
}

function clamp01(n) {
  if (!Number.isFinite(n)) return 0
  return Math.min(1, Math.max(0, n))
}

async function computeSubjective(pool, chain, agentId) {
  const snap = await pool.query(
    `SELECT version, clients FROM reputation_whitelist_snapshots
      WHERE chain = $1 ORDER BY version DESC LIMIT 1`,
    [chain],
  )
  const version = snap.rows.length > 0 ? Number(snap.rows[0].version) : null
  const clients = snap.rows.length > 0 ? parseClients(snap.rows[0].clients) : []
  if (clients.length === 0) return { version, clients, value: null, sampleCount: 0 }

  const { rows } = await pool.query(
    `SELECT client_address, value, value_decimals, revoked
       FROM reputation_feedback
      WHERE chain = $1 AND agent_id = $2 AND revoked = FALSE
        AND LOWER(client_address) = ANY($3::text[])`,
    [chain, agentId, clients],
  )
  const trusted = new Set(clients)
  const scored = rows
    .filter((r) => !r.revoked && trusted.has(String(r.client_address).toLowerCase()))
    .map((r) => normalizeScore(r.value, r.value_decimals))

  if (scored.length === 0) return { version, clients, value: null, sampleCount: 0 }
  const mean = scored.reduce((a, b) => a + b, 0) / scored.length
  return { version, clients, value: clamp01(mean), sampleCount: scored.length }
}

// ── 链上 getSummary ─────────────────────────────────────────────────────────

const clientCache = new Map()

function clientFor(chain) {
  if (!clientCache.has(chain)) {
    clientCache.set(chain, createPublicClient({ transport: http(RPC_URL[chain]) }))
  }
  return clientCache.get(chain)
}

async function readChainSummary(chain, agentId, clients) {
  if (clients.length === 0) return null
  try {
    const r = await clientFor(chain).readContract({
      address: CANONICAL_REPUTATION,
      abi: REPUTATION_ABI,
      functionName: 'getSummary',
      args: [BigInt(agentId), clients, '', ''],
    })
    return {
      count: Number(r[0]),
      value: Number(r[1]) / 10 ** Number(r[2]),
    }
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) }
  }
}

// ── 主流程 ──────────────────────────────────────────────────────────────────

async function checkOne(pool, chain, agentId) {
  if (!RPC_URL[chain]) throw new Error(`unknown chain: ${chain}`)
  const sub = await computeSubjective(pool, chain, agentId)
  const onChain = await readChainSummary(chain, agentId, sub.clients)

  const dbCount = sub.sampleCount
  const dbValue = sub.value === null ? null : sub.value * 100
  const chainCount = onChain && !onChain.error ? onChain.count : null
  const chainValue = onChain && !onChain.error ? onChain.value : null

  let mismatch = false
  if (onChain && onChain.error) {
    console.error(`[${chain}#${agentId}] chain read failed: ${onChain.error}`)
    mismatch = true
  } else if (onChain) {
    mismatch = dbCount !== chainCount
      || (dbValue === null) !== (chainValue === null)
      || (dbValue !== null && chainValue !== null && Math.abs(dbValue - chainValue) > 1e-6)
  }

  return {
    chain,
    agentId,
    whitelistVersion: sub.version ?? '-',
    dbCount,
    dbValue: dbValue === null ? 'null' : dbValue.toFixed(6),
    chainCount: chainCount ?? '-',
    chainValue: chainValue === null ? 'null' : chainValue.toFixed(6),
    mismatch,
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.help) { usage(); return }
  if (!args.all && (!args.agentId || !Number.isSafeInteger(args.agentId))) {
    console.error('--agent-id is required (or use --all)')
    usage()
    process.exit(2)
  }

  const pool = new pg.Pool({
    connectionString: process.env.DATABASE_URL || 'postgresql://localhost:5432/actora_gateway',
  })

  try {
    let targets = []
    if (args.all) {
      const { rows } = await pool.query(
        `SELECT DISTINCT chain, agent_id FROM reputation_feedback
          WHERE chain IN ('bsc', 'ethereum', 'base')
          ORDER BY chain, agent_id`,
      )
      targets = rows.map((r) => ({ chain: String(r.chain), agentId: Number(r.agent_id) }))
      if (targets.length === 0) {
        console.log('no reputation_feedback rows — nothing to recompute')
        return
      }
    } else {
      targets = [{ chain: args.chain, agentId: args.agentId }]
    }

    const results = []
    for (const t of targets) {
      try {
        results.push(await checkOne(pool, t.chain, t.agentId))
      } catch (err) {
        results.push({
          chain: t.chain, agentId: t.agentId, whitelistVersion: '-',
          dbCount: '-', dbValue: '-', chainCount: '-', chainValue: '-',
          mismatch: true,
          error: err instanceof Error ? err.message : String(err),
        })
      }
    }

    console.table(results.map((r) => ({
      chain: r.chain,
      agentId: r.agentId,
      whitelist: r.whitelistVersion,
      dbCount: r.dbCount,
      dbScore: r.dbValue,
      chainCount: r.chainCount,
      chainScore: r.chainValue,
      result: r.mismatch ? 'MISMATCH' : 'ok',
      error: r.error ?? '',
    })))

    const bad = results.filter((r) => r.mismatch)
    if (bad.length > 0) {
      console.error(`\n${bad.length}/${results.length} agent(s) mismatch`)
      process.exitCode = 1
    } else {
      console.log(`\n${results.length} agent(s) match`)
    }
  } finally {
    await pool.end()
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.stack : err)
  process.exit(1)
})
