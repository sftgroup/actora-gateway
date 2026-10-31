// M0 盘点器 —— 身份全量迁移前的链上 / DB 对账（只读，不广播任何交易）
// ---------------------------------------------------------------------------
// 用途：为 WS1 的 M0 步骤产出「legacy 存量真相」：
//   1. 链上：legacy IdentityRegistry 的每个 agent（owner / tokenURI / metadata）；
//   2. DB ：agents / subscription_plans / chain_subscriptions 的现有行；
//   3. 对账：链上有、DB 无（漏索引）/ DB 有、链上无（脏行）/ owner·tokenURI 不一致；
//      并给出 expected 计数（BSC 22 / ETH 0 / Base 1 = 23）。
// 输出：migration-inventory.json（含 legacyAgentId → canonicalAgentId 的空映射，供 M2 回填）。
//
// 运行（在 gateway/ 下，读取 .env）：
//   node scripts/migration-inventory.mjs
//   node scripts/migration-inventory.mjs --out /tmp/inventory.json
// 环境变量：RPC_URL_{BSC,ETHEREUM,BASE}、IDENTITY_REGISTRY_{BSC,ETHEREUM,BASE}、DATABASE_URL
//   - 走 Keel Chain RPC 时用 CHAIN_RPC_URL_<CHAIN> 覆盖 URL，并以 CHAIN_RPC_KEY(_<CHAIN>)
//     作为 `Authorization: Bearer` 鉴权头（与网关 chain-config.ts 的 rpcHeadersFor() 一致）。
// ---------------------------------------------------------------------------
import 'dotenv/config'
import { ethers } from 'ethers'
import pg from 'pg'
import fs from 'node:fs'

const IDENTITY_ABI = [
  'function getCurrentAgentId() view returns (uint256)',
  'function getAgentOwner(uint256 agentId) view returns (address)',
  'function getAgentMetadata(uint256 agentId) view returns ((string key, bytes value)[])',
  'function ownerOf(uint256 tokenId) view returns (address)',
  'function tokenURI(uint256 tokenId) view returns (string)',
  'function agentExists(uint256 agentId) view returns (bool)',
]

/** RPC 解析：CHAIN_RPC_URL_<CHAIN>（Keel）优先，否则 RPC_URL_<CHAIN> / 默认公共节点。 */
function rpcFor(name, fallback) {
  const upper = name.toUpperCase()
  const gatewayUrl = process.env[`CHAIN_RPC_URL_${upper}`]
  if (gatewayUrl) {
    return { url: gatewayUrl, key: process.env[`CHAIN_RPC_KEY_${upper}`] || process.env.CHAIN_RPC_KEY || '' }
  }
  return { url: process.env[`RPC_URL_${upper}`] || fallback, key: '' }
}

const CHAINS = {
  bsc: {
    chainId: 56,
    ...rpcFor('bsc', 'https://bsc-rpc.publicnode.com'),
    identity: process.env.IDENTITY_REGISTRY_BSC || '0xeF96D883e1082E3e102d925c8190A13EEC1ffF33',
    expectedAgents: 22,
  },
  ethereum: {
    chainId: 1,
    ...rpcFor('ethereum', 'https://ethereum-rpc.publicnode.com'),
    identity: process.env.IDENTITY_REGISTRY_ETHEREUM || ethers.ZeroAddress,
    expectedAgents: 0,
  },
  base: {
    chainId: 8453,
    ...rpcFor('base', 'https://base-rpc.publicnode.com'),
    identity: process.env.IDENTITY_REGISTRY_BASE || ethers.ZeroAddress,
    expectedAgents: 1,
  },
}

/** canonical 单例（三链同址），仅用于报告「当前读的是 legacy 还是 canonical」。 */
const CANONICAL_IDENTITY = '0x8004A169FB4a3325136EB29fA0ceB6D2e539a432'

const outArg = process.argv.indexOf('--out')
const OUT = outArg > -1 ? process.argv[outArg + 1] : 'migration-inventory.json'
// --no-db：只扫链上（无 DATABASE_URL 时也能产出 M0 的链上部分）
const NO_DB = process.argv.includes('--no-db')

/** bytes → 可读字符串（非 UTF-8 则回退 hex）。 */
function decodeValue(value) {
  try {
    const text = ethers.toUtf8String(value)
    // 过滤不可打印字符，避免把二进制噪声写进 JSON
    return /^[\x09\x0a\x0d\x20-\x7e\u0080-\uffff]*$/.test(text) ? text : ethers.hexlify(value)
  } catch {
    return ethers.hexlify(value)
  }
}

async function scanChain(name, cfg) {
  const result = { chain: name, chainId: cfg.chainId, identity: cfg.identity, agents: [], warnings: [] }
  if (!cfg.identity || cfg.identity === ethers.ZeroAddress) {
    result.warnings.push('IDENTITY_REGISTRY_* is the zero address — skipped (no legacy deployment)')
    return result
  }
  // 地址大小写不可信（广播产物 / 手工复制），统一按小写解析，避免混合大小写触发
  // ethers 的 checksum 校验失败（legacy Base `0x37F3919D…` 就是这种写法）。
  let identity
  try {
    identity = ethers.getAddress(String(cfg.identity).toLowerCase())
  } catch {
    result.warnings.push(`IDENTITY_REGISTRY_* is not a valid address: ${cfg.identity}`)
    return result
  }
  result.identity = identity
  if (identity.toLowerCase() === CANONICAL_IDENTITY.toLowerCase()) {
    result.warnings.push(
      'identity points at the canonical singleton, not legacy — M0 must read the LEGACY registry address',
    )
    return result
  }
  const request = new ethers.FetchRequest(cfg.url)
  if (cfg.key) request.setHeader('Authorization', `Bearer ${cfg.key}`)
  const provider = new ethers.JsonRpcProvider(request)
  const registry = new ethers.Contract(identity, IDENTITY_ABI, provider)

  let lastId = 0n
  try {
    lastId = await registry.getCurrentAgentId()
  } catch (err) {
    result.warnings.push(`getCurrentAgentId() failed: ${err.shortMessage || err.message}`)
    return result
  }

  // legacy 为 1-based（`++_currentAgentId`），故 1..lastId 即全部 agent
  for (let id = 1n; id <= lastId; id++) {
    const entry = { agentId: Number(id), owner: null, tokenURI: null, metadata: {}, errors: [] }
    try {
      entry.owner = await registry.getAgentOwner(id)
      entry.tokenURI = await registry.tokenURI(id)
      const pairs = await registry.getAgentMetadata(id)
      for (const p of pairs) entry.metadata[p.key] = decodeValue(p.value)
    } catch (err) {
      entry.errors.push(err.shortMessage || err.message)
    }
    result.agents.push(entry)
  }
  result.lastId = Number(lastId)
  result.expected = cfg.expectedAgents
  return result
}

async function scanDb(pool) {
  const [agents, plans, subs] = await Promise.all([
    pool.query(
      `SELECT chain, id, owner, token_uri, metadata_json, is_active, synced_at
         FROM agents ORDER BY chain, id`,
    ),
    pool.query(
      `SELECT chain, plan_id, agent_id, price, period, pay_token, trial_days, active
         FROM subscription_plans ORDER BY chain, plan_id`,
    ),
    pool.query(
      `SELECT chain, subscription_id, agent_id, subscriber, status, expires_at
         FROM chain_subscriptions ORDER BY chain, subscription_id`,
    ),
  ])
  return { agents: agents.rows, plans: plans.rows, subscriptions: subs.rows }
}

function reconcile(chainReport, dbAgents) {
  const onchain = new Map(chainReport.agents.map((a) => [a.agentId, a]))
  const db = new Map(dbAgents.map((a) => [Number(a.id), a]))
  const missingInDb = [...onchain.keys()].filter((id) => !db.has(id))
  const extraInDb = [...db.keys()].filter((id) => !onchain.has(id))
  const mismatch = []
  for (const [id, a] of onchain) {
    const row = db.get(id)
    if (!row) continue
    const ownerDiff = String(row.owner || '').toLowerCase() !== String(a.owner || '').toLowerCase()
    const uriDiff = String(row.token_uri || '') !== String(a.tokenURI || '')
    if (ownerDiff || uriDiff) mismatch.push({ agentId: id, ownerDiff, uriDiff, db: row, chain: a })
  }
  return { onchain: onchain.size, db: db.size, missingInDb, extraInDb, mismatch }
}

const pool = NO_DB
  ? null
  : new pg.Pool({ connectionString: process.env.DATABASE_URL || 'postgresql://localhost:5432/actora_gateway' })
const report = { generatedAt: new Date().toISOString(), canonicalIdentity: CANONICAL_IDENTITY, chains: {}, db: null }
let failed = false

try {
  const db = NO_DB ? { agents: [], plans: [], subscriptions: [] } : await scanDb(pool)
  if (!NO_DB) {
    report.db = {
      agents: db.agents.length,
      plans: db.plans.length,
      subscriptions: db.subscriptions.length,
    }
  }
  for (const [name, cfg] of Object.entries(CHAINS)) {
    const chainReport = await scanChain(name, cfg)
    if (!NO_DB) {
      chainReport.reconcile = reconcile(chainReport, db.agents.filter((a) => a.chain === name))
      chainReport.plans = db.plans.filter((p) => p.chain === name).length
      chainReport.subscriptions = db.subscriptions.filter((s) => s.chain === name).length
    }
    chainReport.legacyToCanonical = Object.fromEntries(chainReport.agents.map((a) => [a.agentId, null]))
    report.chains[name] = chainReport
  }
  report.totals = {
    onchain: Object.values(report.chains).reduce((s, c) => s + c.agents.length, 0),
    expected: Object.values(CHAINS).reduce((s, c) => s + c.expectedAgents, 0),
    dbAgents: db.agents.length,
  }
} catch (err) {
  failed = true
  console.error('inventory failed:', err.message)
} finally {
  if (pool) await pool.end()
}

fs.writeFileSync(OUT, JSON.stringify(report, null, 2))
for (const [name, c] of Object.entries(report.chains)) {
  console.log(
    `[${name}] onchain=${c.agents.length} (expected ${c.expected ?? '?'}) db=${c.reconcile?.db ?? 0} ` +
      `missingInDb=${c.reconcile?.missingInDb.length ?? 0} extraInDb=${c.reconcile?.extraInDb.length ?? 0} ` +
      `mismatch=${c.reconcile?.mismatch.length ?? 0} plans=${c.plans ?? 0} subs=${c.subscriptions ?? 0}`,
  )
  for (const w of c.warnings) console.log(`  ⚠ ${w}`)
}
if (report.totals) {
  console.log(`[total] onchain=${report.totals.onchain} expected=${report.totals.expected} dbAgents=${report.totals.dbAgents}`)
}
console.log(`written: ${OUT}`)
if (failed) process.exitCode = 1
