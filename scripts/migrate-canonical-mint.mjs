// M2 铸造器 —— 纯 EOA 交易，把 legacy agent 重铸到 canonical IdentityRegistry
// ---------------------------------------------------------------------------
// 不做任何合约部署。每笔 agent 分两步：
//   1) platform EOA 调 canonical `register(tokenURI, metadata)` → NFT 先铸给自己；
//   2) 若目标 owner 不是自己，立刻 `transferFrom(platform, owner, tokenId)`。
//      （transfer 会自动清空 agentWallet —— 迁移只搬 NFT，不绑定钱包）
//
// 幂等/断点续跑：映射文件在每笔交易后立即落盘；重跑时按 ownerOf 判断续做。
//
// 运行（在 gateway/ 下）：
//   node scripts/migrate-canonical-mint.mjs --chain bsc --input /tmp/migrate-bsc.json \
//        --mapping /tmp/mapping-bsc.json --ids 1 --dry-run
//   node scripts/migrate-canonical-mint.mjs --chain bsc --input /tmp/migrate-bsc.json \
//        --mapping /tmp/mapping-bsc.json --ids 1 --send
// 私钥：MIGRATION_PK（只从环境变量读，不落盘、不打日志）
// ---------------------------------------------------------------------------
import 'dotenv/config'
import { ethers } from 'ethers'
import fs from 'node:fs'
import path from 'node:path'

const CANONICAL_IDENTITY = '0x8004A169FB4a3325136EB29fA0ceB6D2e539a432'
const CANONICAL_ABI = [
  'function register(string agentURI, (string metadataKey, bytes metadataValue)[] metadata) returns (uint256)',
  'function ownerOf(uint256 tokenId) view returns (address)',
  'function tokenURI(uint256 tokenId) view returns (string)',
  'function getMetadata(uint256 agentId, string metadataKey) view returns (bytes)',
  'function transferFrom(address from, address to, uint256 tokenId)',
  'event Transfer(address indexed from, address indexed to, uint256 indexed tokenId)',
]

const CHAINS = {
  bsc: { chainId: 56, rpc: process.env.RPC_URL_BSC || 'https://bsc.blockrazor.xyz' },
  base: { chainId: 8453, rpc: process.env.RPC_URL_BASE || 'https://mainnet.base.org' },
}

const args = process.argv.slice(2)
const opt = (name, fallback) => {
  const i = args.indexOf(`--${name}`)
  return i >= 0 ? args[i + 1] : fallback
}
const chainKey = opt('chain')
const inputPath = opt('input')
const mappingPath = opt('mapping')
const idsArg = opt('ids')
const dryRun = args.includes('--dry-run') || !args.includes('--send')

if (!chainKey || !CHAINS[chainKey]) throw new Error(`--chain must be bsc|base`)
if (!inputPath || !mappingPath) throw new Error('--input and --mapping are required')

const chain = CHAINS[chainKey]
const provider = new ethers.JsonRpcProvider(chain.rpc, chain.chainId, { staticNetwork: true })
const iface = new ethers.Interface(CANONICAL_ABI)
const registry = new ethers.Contract(CANONICAL_IDENTITY, CANONICAL_ABI, provider)

const inventory = JSON.parse(fs.readFileSync(path.resolve(inputPath), 'utf8'))
const all = inventory.agents ?? []
const wanted = idsArg
  ? idsArg.split(',').map((x) => Number(x.trim()))
  : all.map((a) => a.legacyId)
const targets = wanted.map((id) => {
  const row = all.find((a) => a.legacyId === id)
  if (!row) throw new Error(`legacyId ${id} not found in ${inputPath}`)
  if (!row.tokenURI) throw new Error(`legacyId ${id} has no tokenURI`)
  return row
})

function loadMapping() {
  if (!fs.existsSync(mappingPath)) return { chain: chainKey, canonical: CANONICAL_IDENTITY, entries: [] }
  return JSON.parse(fs.readFileSync(mappingPath, 'utf8'))
}
function saveMapping(data) {
  const tmp = `${mappingPath}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2))
  fs.renameSync(tmp, mappingPath)
}

function encodeRegister(row) {
  const metadata = (row.metadata ?? []).map((m) => ({ metadataKey: m.key, metadataValue: m.valueHex }))
  return iface.encodeFunctionData('register', [row.tokenURI, metadata])
}

async function verify(canonicalId, row) {
  const owner = await registry.ownerOf(canonicalId)
  if (owner.toLowerCase() !== row.owner.toLowerCase()) {
    throw new Error(`owner mismatch: ${owner} != ${row.owner}`)
  }
  const uri = await registry.tokenURI(canonicalId)
  if (uri !== row.tokenURI) throw new Error('tokenURI mismatch')
  for (const m of row.metadata ?? []) {
    const value = (await registry.getMetadata(canonicalId, m.key)).toLowerCase()
    if (value !== m.valueHex.toLowerCase()) throw new Error(`metadata mismatch: ${m.key}`)
  }
  return { owner, uri, metadataKeys: (row.metadata ?? []).length }
}

/** BSC 走 legacy 交易（type 0）；Base 走 EIP-1559。 */
async function feeOverrides() {
  if (chainKey !== 'bsc') return {}
  const fees = await provider.getFeeData()
  return { type: 0, gasPrice: fees.gasPrice ?? ethers.parseUnits('1', 'gwei') }
}

async function main() {
  if (args.includes('--verify-only')) {
    const mapping = loadMapping()
    for (const entry of mapping.entries) {
      const row = all.find((a) => a.legacyId === entry.legacyId)
      if (!row) continue
      const check = await verify(entry.canonicalId, row)
      console.log(`  #${entry.legacyId} → ${entry.canonicalId} owner=${check.owner} metadata=${check.metadataKeys} OK`)
    }
    return
  }

  if (dryRun) {
    console.log(`DRY-RUN ${chainKey} chainId=${chain.chainId} rpc=${chain.rpc} agents=${targets.length}`)
    for (const row of targets) {
      const data = encodeRegister(row)
      const from = process.env.MIGRATION_PK ? new ethers.Wallet(process.env.MIGRATION_PK).address : undefined
      const out = { legacyId: row.legacyId, owner: row.owner, calldataBytes: (data.length - 2) / 2 }
      if (from) {
        out.simulatedId = String(await provider.call({ from, to: CANONICAL_IDENTITY, data }))
        out.gas = String(await provider.estimateGas({ from, to: CANONICAL_IDENTITY, data }))
      }
      console.log(JSON.stringify(out))
    }
    return
  }

  const pk = process.env.MIGRATION_PK
  if (!pk) throw new Error('MIGRATION_PK is required for --send')
  const wallet = new ethers.Wallet(pk, provider)
  const platform = wallet.address
  console.log(`SEND ${chainKey} platform=${platform} agents=${targets.length}`)

  const mapping = loadMapping()
  const byLegacy = new Map(mapping.entries.map((e) => [e.legacyId, e]))

  for (const row of targets) {
    let entry = byLegacy.get(row.legacyId)

    // 续跑：已有 tokenId 但还没转给目标 owner
    if (entry?.canonicalId) {
      const current = await registry.ownerOf(entry.canonicalId)
      if (current.toLowerCase() === row.owner.toLowerCase()) {
        console.log(`  #${row.legacyId} already migrated → ${entry.canonicalId} (skip)`)
        continue
      }
      if (current.toLowerCase() !== platform.toLowerCase()) {
        throw new Error(`#${row.legacyId} canonical=${entry.canonicalId} owned by unexpected ${current}`)
      }
      console.log(`  #${row.legacyId} resume transfer ${entry.canonicalId} → ${row.owner}`)
      const tx = await wallet.sendTransaction({
        to: CANONICAL_IDENTITY,
        data: iface.encodeFunctionData('transferFrom', [platform, row.owner, entry.canonicalId]),
      })
      const rc = await tx.wait()
      entry.transferTx = rc.hash
      entry.status = 'done'
      saveMapping(mapping)
      console.log(`  #${row.legacyId} transferred tx=${rc.hash}`)
      continue
    }

    // 1) 铸造
    const data = encodeRegister(row)
    const gas = await provider.estimateGas({ from: platform, to: CANONICAL_IDENTITY, data })
    const gasLimit = (gas * 13n) / 10n
    const tx = await wallet.sendTransaction({ to: CANONICAL_IDENTITY, data, gasLimit, ...(await feeOverrides()) })
    const rc = await tx.wait()
    const transferLog = rc.logs
      .filter((l) => l.address.toLowerCase() === CANONICAL_IDENTITY.toLowerCase())
      .map((l) => {
        try {
          return iface.parseLog({ topics: [...l.topics], data: l.data })
        } catch {
          return null
        }
      })
      .find((p) => p && p.name === 'Transfer' && p.args.from === ethers.ZeroAddress)
    if (!transferLog) throw new Error(`#${row.legacyId} mint receipt has no Transfer(0x0) log`)
    const canonicalId = Number(transferLog.args.tokenId)
    console.log(`  #${row.legacyId} minted → ${canonicalId} tx=${rc.hash} gas=${rc.gasUsed}`)

    entry = {
      legacyId: row.legacyId,
      canonicalId,
      owner: row.owner,
      mintTx: rc.hash,
      transferTx: null,
      status: 'minted',
    }
    mapping.entries.push(entry)
    byLegacy.set(row.legacyId, entry)
    saveMapping(mapping)

    // 2) 转移给原 owner（Base#1 的 owner 就是 platform，跳过）
    if (row.owner.toLowerCase() !== platform.toLowerCase()) {
      const ttx = await wallet.sendTransaction({
        to: CANONICAL_IDENTITY,
        data: iface.encodeFunctionData('transferFrom', [platform, row.owner, canonicalId]),
        ...(await feeOverrides()),
      })
      const trc = await ttx.wait()
      entry.transferTx = trc.hash
      entry.status = 'done'
      saveMapping(mapping)
      console.log(`  #${row.legacyId} transferred tx=${trc.hash}`)
    } else {
      entry.status = 'done'
      saveMapping(mapping)
      console.log(`  #${row.legacyId} owner is platform, no transfer`)
    }

    const check = await verify(canonicalId, row)
    console.log(`  #${row.legacyId} verified owner=${check.owner} uri=${check.uri.slice(0, 24)}… metadata=${check.metadataKeys}`)
  }

  console.log(`DONE entries=${mapping.entries.length} mapping=${mappingPath}`)
}

main().catch((err) => {
  console.error('FAILED:', err.stack ?? err.message)
  process.exit(1)
})
