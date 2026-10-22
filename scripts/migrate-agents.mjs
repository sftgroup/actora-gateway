// M2 迁移执行器 —— 按 M0 盘点结果把 legacy agent 逐个迁到官方 canonical 单例
// ---------------------------------------------------------------------------
// 输入：`migration-inventory.json`（由 migration-inventory.mjs 生成）
// 输出：`migration-map.json`（legacyAgentId → canonicalAgentId + owner + txHash）
//
// 默认 **dry-run**（只打印计划，不发交易）；必须显式 `--broadcast` 才会广播。
//
// 运行（在 gateway/ 下，读取 .env）：
//   node scripts/migrate-agents.mjs                      # dry-run，全链
//   node scripts/migrate-agents.mjs --chain bsc          # 只跑 BSC
//   node scripts/migrate-agents.mjs --broadcast          # 真正发交易
//
// 环境变量：
//   PRIVATE_KEY               必填（付 gas；任何地址均可，迁移结果归属原 owner）
//   MIGRATOR_BSC / MIGRATOR_ETHEREUM / MIGRATOR_BASE    AgentMigrator 地址（未配置的链跳过）
//   CHAIN_RPC_URL_<CHAIN> + CHAIN_RPC_KEY(_<CHAIN>)     Keel 入口（可选）
//   RPC_URL_<CHAIN>                                     公共节点回退
//
// 幂等：先 `isMigrated(legacyId)`，已迁移则直接复用 `canonicalAgentIdOf()` 写回映射；
//       每成功一笔即落盘，进程中断后重跑不会重复迁移。
// ---------------------------------------------------------------------------
import 'dotenv/config'
import { ethers } from 'ethers'
import fs from 'node:fs'

const MIGRATOR_ABI = [
  'function migrate(uint256 legacyAgentId) returns (uint256 canonicalAgentId)',
  'function isMigrated(uint256 legacyAgentId) view returns (bool)',
  'function canonicalAgentIdOf(uint256 legacyAgentId) view returns (uint256)',
  'function canonicalRegistry() view returns (address)',
  'function legacyRegistry() view returns (address)',
  'event AgentMigrated(uint256 indexed legacyAgentId, uint256 indexed canonicalAgentId, address indexed owner, string tokenURI)',
  'event WalletRebindRequired(uint256 indexed legacyAgentId, uint256 indexed canonicalAgentId, address indexed owner, address legacyAgentWallet)',
]

const argOf = (flag, fallback) => {
  const i = process.argv.indexOf(flag)
  return i > -1 ? process.argv[i + 1] : fallback
}
const INVENTORY = argOf('--inventory', 'migration-inventory.json')
const MAP_PATH = argOf('--map', 'migration-map.json')
const ONLY_CHAIN = argOf('--chain', '')
const BROADCAST = process.argv.includes('--broadcast')

const RPC_FALLBACK = {
  bsc: 'https://bsc-rpc.publicnode.com',
  ethereum: 'https://ethereum-rpc.publicnode.com',
  base: 'https://base-rpc.publicnode.com',
}

function rpcFor(name) {
  const upper = name.toUpperCase()
  const gatewayUrl = process.env[`CHAIN_RPC_URL_${upper}`]
  if (gatewayUrl) {
    return { url: gatewayUrl, key: process.env[`CHAIN_RPC_KEY_${upper}`] || process.env.CHAIN_RPC_KEY || '' }
  }
  return { url: process.env[`RPC_URL_${upper}`] || RPC_FALLBACK[name], key: '' }
}

function providerFor(name) {
  const { url, key } = rpcFor(name)
  const request = new ethers.FetchRequest(url)
  if (key) request.setHeader('X-Service-Key', key)
  return new ethers.JsonRpcProvider(request)
}

function loadMap() {
  if (!fs.existsSync(MAP_PATH)) {
    return { generatedAt: null, chains: {} }
  }
  return JSON.parse(fs.readFileSync(MAP_PATH, 'utf8'))
}

/** 原子落盘：先写临时文件再 rename，避免中断留下半个 JSON。 */
function saveMap(map) {
  map.generatedAt = new Date().toISOString()
  const tmp = `${MAP_PATH}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(map, null, 2))
  fs.renameSync(tmp, MAP_PATH)
}

const inventory = JSON.parse(fs.readFileSync(INVENTORY, 'utf8'))
const map = loadMap()
const wallet = process.env.PRIVATE_KEY ? new ethers.Wallet(process.env.PRIVATE_KEY) : null

if (BROADCAST && !wallet) {
  console.error('PRIVATE_KEY is required with --broadcast')
  process.exit(1)
}

console.log(`mode=${BROADCAST ? 'BROADCAST' : 'dry-run'} inventory=${INVENTORY} map=${MAP_PATH}`)
if (wallet) console.log(`gas payer=${wallet.address}`)

let totals = { migrated: 0, already: 0, skipped: 0, failed: 0 }

for (const [chain, report] of Object.entries(inventory.chains || {})) {
  if (ONLY_CHAIN && chain !== ONLY_CHAIN) continue

  const migratorAddress = process.env[`MIGRATOR_${chain.toUpperCase()}`]
  if (!migratorAddress) {
    console.log(`[${chain}] skip — MIGRATOR_${chain.toUpperCase()} not configured`)
    continue
  }
  if (!report.agents?.length) {
    console.log(`[${chain}] skip — inventory has no legacy agents`)
    continue
  }

  const provider = providerFor(chain)
  const migrator = new ethers.Contract(migratorAddress, MIGRATOR_ABI, wallet ? wallet.connect(provider) : provider)
  const chainMap = (map.chains[chain] ||= {
    migrator: migratorAddress,
    legacy: report.identity || null,
    canonical: null,
    agents: [],
  })
  chainMap.migrator = migratorAddress
  chainMap.legacy = report.identity || chainMap.legacy

  try {
    chainMap.canonical = await migrator.canonicalRegistry()
  } catch (err) {
    console.error(`[${chain}] cannot read canonicalRegistry(): ${err.shortMessage || err.message}`)
    totals.failed += report.agents.length
    continue
  }

  const byLegacy = new Map(chainMap.agents.map((a) => [String(a.legacyAgentId), a]))

  for (const agent of report.agents) {
    const legacyAgentId = Number(agent.agentId)
    const key = String(legacyAgentId)
    const existing = byLegacy.get(key)

    try {
      if (await migrator.isMigrated(legacyAgentId)) {
        const canonicalAgentId = Number(await migrator.canonicalAgentIdOf(legacyAgentId))
        const record = existing || { legacyAgentId, owner: agent.owner }
        record.canonicalAgentId = canonicalAgentId
        record.alreadyMigrated = true
        if (!existing) chainMap.agents.push(record)
        byLegacy.set(key, record)
        totals.already += 1
        console.log(`[${chain}] legacy ${legacyAgentId} already migrated → canonical ${canonicalAgentId}`)
        continue
      }

      if (!agent.owner) {
        totals.skipped += 1
        console.log(`[${chain}] legacy ${legacyAgentId} skip — inventory has no owner (${agent.errors?.join('; ') || 'unknown'})`)
        continue
      }

      if (!BROADCAST) {
        console.log(`[${chain}] plan legacy ${legacyAgentId} → owner ${agent.owner} uri=${agent.tokenURI || ''}`)
        continue
      }

      const tx = await migrator.migrate(legacyAgentId)
      const receipt = await tx.wait()
      if (!receipt || receipt.status !== 1) throw new Error(`tx ${tx.hash} failed`)

      let canonicalAgentId = null
      let walletRebindRequired = false
      let rebindWallet = null
      for (const log of receipt.logs) {
        let parsed
        try {
          parsed = migrator.interface.parseLog(log)
        } catch {
          continue
        }
        if (parsed?.name === 'AgentMigrated') canonicalAgentId = Number(parsed.args.canonicalAgentId)
        if (parsed?.name === 'WalletRebindRequired') {
          walletRebindRequired = true
          rebindWallet = parsed.args.legacyAgentWallet
        }
      }
      if (canonicalAgentId === null) canonicalAgentId = Number(await migrator.canonicalAgentIdOf(legacyAgentId))

      const record = {
        legacyAgentId,
        canonicalAgentId,
        owner: agent.owner,
        tokenURI: agent.tokenURI,
        txHash: tx.hash,
        blockNumber: receipt.blockNumber,
        walletRebindRequired,
        legacyAgentWallet: rebindWallet,
      }
      chainMap.agents.push(record)
      byLegacy.set(key, record)
      saveMap(map)
      totals.migrated += 1
      console.log(
        `[${chain}] migrated legacy ${legacyAgentId} → canonical ${canonicalAgentId}` +
          (walletRebindRequired ? ` (rebind required: ${rebindWallet})` : ''),
      )
    } catch (err) {
      totals.failed += 1
      const reason = err.shortMessage || err.message
      console.error(`[${chain}] legacy ${legacyAgentId} FAILED: ${reason}`)
      // 单条失败不阻断后续；映射文件保留已成功部分，便于重入
    }
  }

  saveMap(map)
}

saveMap(map)
console.log(
  `done: migrated=${totals.migrated} already=${totals.already} skipped=${totals.skipped} failed=${totals.failed}`,
)
console.log(`written: ${MAP_PATH}`)
if (totals.failed > 0) process.exitCode = 1
