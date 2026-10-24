// ---------------------------------------------------------------------------
// Actora Gateway — WS9 结算承诺中继（Option A：SettlementRegistry）
// ---------------------------------------------------------------------------
// 作用：把 PC-4 的结算记录（`payment_settlements`，即 `getSettlement(reference)`
// 的唯一事实源）写进链上 `SettlementRegistry`，供 `PaymentReputationOracle`
// 在非 ERC-8183 轨道（x402 / a2a / sessionKey）上做逐字段交叉核对。
//
// 信任模型：writer 地址由 Oracle 部署脚本 `SETTLEMENT_WRITER` 授权；本服务用
// `SETTLEMENT_WRITER_PRIVATE_KEY` 签名。默认关闭（SETTLEMENT_COMMIT_ENABLED）。
//
// 约定：
//   * settlementRef = keccak256(utf8(reference))，与付款方 SettlementProof 一致；
//   * agentId 必须由调用方在 `metadata.agentId` 显式给出（不猜测、不兜底）；
//   * rail 取 `metadata.rail`，缺省回退结算 `method`（如 x402）；
//   * 合约层幂等：同一 settlementRef 重复写入会 revert `Registry__AlreadyWritten`，
//     本服务视为「已提交」成功。
// ---------------------------------------------------------------------------

import {
  createWalletClient,
  keccak256,
  stringToHex,
  type Address,
  type Hex,
} from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { config } from '../config'
import { CHAINS, normalizeChain, rpcTransport, type ChainKey } from './chain-config'
import { log } from './chain-data-reader'
import { getSettlement, type SettlementRecord } from './payment-settlements'

const SETTLEMENT_REGISTRY_ABI = [
  {
    type: 'function',
    name: 'writeSettlement',
    stateMutability: 'nonpayable',
    inputs: [
      { name: 'settlementRef', type: 'bytes32' },
      { name: 'agentId', type: 'uint256' },
      { name: 'payer', type: 'address' },
      { name: 'asset', type: 'address' },
      { name: 'amount', type: 'uint256' },
      { name: 'rail', type: 'string' },
      { name: 'settledAt', type: 'uint64' },
    ],
    outputs: [],
  },
] as const

export interface SettleCommitResult {
  committed: boolean
  reason?: string
  txHash?: Hex
}

/** 是否具备提交条件（开关 + writer 私钥；registry 地址按结算所在链取，见下）。 */
export function settlementCommitEnabled(): boolean {
  return (
    config.settlementCommitEnabled &&
    /^0x[0-9a-fA-F]{64}$/.test(config.settlementWriterPrivateKey)
  )
}

function parseAgentId(record: SettlementRecord): bigint | null {
  const raw = (record.metadata as Record<string, unknown> | undefined)?.agentId
  if (typeof raw !== 'number' && typeof raw !== 'string') return null
  const text = String(raw).trim()
  if (!/^\d+$/.test(text)) return null
  const id = BigInt(text)
  return id > 0n ? id : null
}

function resolveRail(record: SettlementRecord): string | null {
  const metaRail = (record.metadata as Record<string, unknown> | undefined)?.rail
  if (typeof metaRail === 'string' && metaRail.trim()) return metaRail.trim()
  const method = (record.method ?? '').trim()
  return method || null
}

function resolveRegistry(chain: ChainKey): string {
  return (CHAINS[chain].settlementRegistry ?? '').trim()
}

/**
 * 读取 PC-4 结算记录并写入链上 SettlementRegistry。
 * 目标链由 `record.chain` 决定（逐链路由），registry 地址同样按链取。
 * 任何不可提交的原因都返回 `committed:false`（不抛错，调用方无需 try/catch）；
 * 链上广播失败会被记录并返回 `reason:'failed'`。
 */
export async function commitSettlementByReference(reference: string): Promise<SettleCommitResult> {
  if (!settlementCommitEnabled()) return { committed: false, reason: 'disabled' }

  const record = await getSettlement(reference)
  if (!record) return { committed: false, reason: 'not_found' }

  const chain = normalizeChain(record.chain)
  if (!chain) return { committed: false, reason: 'invalid_chain_config' }

  const registryAddress = resolveRegistry(chain)
  if (!/^0x[0-9a-fA-F]{40}$/.test(registryAddress)) {
    return { committed: false, reason: 'no_registry' }
  }

  const agentId = parseAgentId(record)
  if (agentId === null) return { committed: false, reason: 'missing_agent' }

  const rail = resolveRail(record)
  if (!rail) return { committed: false, reason: 'missing_rail' }

  const payer = record.payer as Address
  const asset = record.asset as Address
  if (!/^0x[0-9a-fA-F]{40}$/.test(payer) || !/^0x[0-9a-fA-F]{40}$/.test(asset)) {
    return { committed: false, reason: 'invalid_record' }
  }

  const info = CHAINS[chain]
  const chainObj = {
    id: info.chainId,
    name: chain,
    nativeCurrency: { name: 'Native', symbol: 'NATIVE', decimals: 18 },
    rpcUrls: { default: { http: [info.rpcUrl] } },
  }
  const account = privateKeyToAccount(config.settlementWriterPrivateKey as Hex)
  const wallet = createWalletClient({ chain: chainObj as any, transport: rpcTransport(chain) })

  const settlementRef = keccak256(stringToHex(record.reference))
  const settledAt = BigInt(Math.floor(Date.parse(record.settledAt) / 1000))

  try {
    const txHash = await wallet.writeContract({
      chain: chainObj as any,
      account,
      address: registryAddress as Address,
      abi: SETTLEMENT_REGISTRY_ABI,
      functionName: 'writeSettlement',
      args: [settlementRef, agentId, payer, asset, BigInt(record.amountWei), rail, settledAt],
    })
    log.info(
      `[settlement-commit] ${record.reference} → ${chain} ref=${settlementRef} agent=${agentId} tx=${txHash}`,
    )
    return { committed: true, txHash }
  } catch (err) {
    const message = (err as Error).message ?? String(err)
    // 合约层幂等：已写过即视为成功
    if (message.includes('AlreadyWritten')) {
      log.info(`[settlement-commit] ${record.reference} already on-chain (${chain})`)
      return { committed: true, reason: 'already_written' }
    }
    log.error(`[settlement-commit] ${record.reference} failed (${chain}): ${message}`)
    return { committed: false, reason: 'failed' }
  }
}
