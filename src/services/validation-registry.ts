// ---------------------------------------------------------------------------
// Actora Gateway — ValidationRegistry（ERC-8004 canonical, verbatim）链上接入
// ---------------------------------------------------------------------------
// 合约以 contracts/src/erc8004-canonical/ValidationRegistryUpgradeable.sol 为准：
//   validationRequest(address validatorAddress, uint256 agentId, string requestURI, bytes32 requestHash)
//   validationResponse(bytes32 requestHash, uint8 response, string responseURI, bytes32 responseHash, string tag)
//   getValidationStatus(bytes32 requestHash) view returns
//     (address validatorAddress, uint256 agentId, uint8 response, bytes32 responseHash, string tag, uint256 lastUpdate)
//
// 口径：
//   * 地址只取 CHAINS[chain].validationRegistry；空串/非法 = 该链未部署 → 409，
//     绝不回落到其它链（避免把请求写到错误的链上）。
//   * writer 复用 SETTLEMENT_WRITER_PRIVATE_KEY；未配置 → 503。
//   * requestValidation 的 validator 缺省为 writer 自身（只有 validator 能 respond）。
// ---------------------------------------------------------------------------

import { createPublicClient, createWalletClient, parseAbi } from 'viem'
import type { Address, Hex, PublicClient } from 'viem'
import { privateKeyToAccount, type PrivateKeyAccount } from 'viem/accounts'
import { config } from '../config'
import { CHAINS, rpcTransport, type ChainKey } from './chain-config'

export const VALIDATION_REGISTRY_ABI = parseAbi([
  'function validationRequest(address validatorAddress, uint256 agentId, string requestURI, bytes32 requestHash)',
  'function validationResponse(bytes32 requestHash, uint8 response, string responseURI, bytes32 responseHash, string tag)',
  'function getValidationStatus(bytes32 requestHash) view returns (address validatorAddress, uint256 agentId, uint8 response, bytes32 responseHash, string tag, uint256 lastUpdate)',
])

export type ValidationRegistryErrorCode = 'VALIDATION_NOT_CONFIGURED' | 'VALIDATION_WRITER_UNAVAILABLE'

export class ValidationRegistryError extends Error {
  constructor(
    readonly code: ValidationRegistryErrorCode,
    readonly status: 409 | 503,
    message: string,
  ) {
    super(message)
    this.name = 'ValidationRegistryError'
  }
}

const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/
const HASH_RE = /^0x[0-9a-fA-F]{64}$/

/** 该链的 ValidationRegistry 地址；未部署（空串/非法）→ 抛 409。 */
export function validationRegistryFor(chain: ChainKey): Address {
  const address = (CHAINS[chain]?.validationRegistry ?? '').trim()
  if (!ADDRESS_RE.test(address)) {
    throw new ValidationRegistryError(
      'VALIDATION_NOT_CONFIGURED',
      409,
      `ValidationRegistry is not deployed on ${chain}`,
    )
  }
  return address as Address
}

/** writer 账号；私钥缺失/非法 → 抛 503（不读取其它 key 兜底）。 */
function writerAccount(): PrivateKeyAccount {
  const key = config.settlementWriterPrivateKey
  if (!HASH_RE.test(key)) {
    throw new ValidationRegistryError(
      'VALIDATION_WRITER_UNAVAILABLE',
      503,
      'SETTLEMENT_WRITER_PRIVATE_KEY is not configured',
    )
  }
  return privateKeyToAccount(key as Hex)
}

// ── viem client（按链缓存；RPC 统一走 rpcTransport）──────────────────────────

const publicClients: Partial<Record<ChainKey, PublicClient>> = {}

function publicClientFor(chain: ChainKey): PublicClient {
  if (!publicClients[chain]) {
    publicClients[chain] = createPublicClient({ transport: rpcTransport(chain) })
  }
  return publicClients[chain]!
}

function chainObjectFor(chain: ChainKey) {
  const info = CHAINS[chain]
  return {
    id: info.chainId,
    name: chain,
    nativeCurrency: { name: 'Native', symbol: 'NATIVE', decimals: 18 },
    rpcUrls: { default: { http: [info.rpcUrl] } },
  }
}

// ── 写入 ────────────────────────────────────────────────────────────────────

export interface RequestValidationInput {
  agentId: number | bigint
  requestHash: Hex
  requestURI?: string
  /** 缺省为 writer 自身（之后由同一 writer 发 validationResponse）。 */
  validatorAddress?: Address
}

/** 发链上 validationRequest，返回交易哈希。 */
export async function requestValidation(chain: ChainKey, input: RequestValidationInput): Promise<Hex> {
  const address = validationRegistryFor(chain)
  const account = writerAccount()
  const chainObject = chainObjectFor(chain)
  const wallet = createWalletClient({ chain: chainObject as any, transport: rpcTransport(chain) })

  return wallet.writeContract({
    chain: chainObject as any,
    account,
    address,
    abi: VALIDATION_REGISTRY_ABI,
    functionName: 'validationRequest',
    args: [
      input.validatorAddress ?? account.address,
      BigInt(input.agentId),
      input.requestURI ?? '',
      input.requestHash,
    ],
  })
}

export interface RespondValidationInput {
  requestHash: Hex
  /** 0..100（合约 require(response <= 100)）。 */
  response: number
  responseURI?: string
  /** 执行后哈希（manifestHash）；调用方必须给出非零 bytes32。 */
  responseHash: Hex
  tag?: string
}

/** 发链上 validationResponse（只有 request 时的 validator 可调用），返回交易哈希。 */
export async function respondValidation(chain: ChainKey, input: RespondValidationInput): Promise<Hex> {
  const address = validationRegistryFor(chain)
  const account = writerAccount()
  const chainObject = chainObjectFor(chain)
  const wallet = createWalletClient({ chain: chainObject as any, transport: rpcTransport(chain) })

  return wallet.writeContract({
    chain: chainObject as any,
    account,
    address,
    abi: VALIDATION_REGISTRY_ABI,
    functionName: 'validationResponse',
    args: [
      input.requestHash,
      input.response,
      input.responseURI ?? '',
      input.responseHash,
      input.tag ?? '',
    ],
  })
}

// ── 读取 ────────────────────────────────────────────────────────────────────

export interface ValidationStatusRecord {
  validatorAddress: Address
  agentId: number
  response: number
  responseHash: Hex
  tag: string
  lastUpdate: number
}

/**
 * 读取链上验证状态。合约对未知 requestHash revert `unknown` → 返回 null；
 * 未部署链仍抛 409；其它 RPC 错误向上抛（避免把网络故障伪装成「不存在」）。
 */
export async function readValidationStatus(
  chain: ChainKey,
  requestHash: Hex,
): Promise<ValidationStatusRecord | null> {
  const address = validationRegistryFor(chain)
  try {
    const r = (await publicClientFor(chain).readContract({
      address,
      abi: VALIDATION_REGISTRY_ABI,
      functionName: 'getValidationStatus',
      args: [requestHash],
    })) as readonly [Address, bigint, number, Hex, string, bigint]

    return {
      validatorAddress: r[0],
      agentId: Number(r[1]),
      response: Number(r[2]),
      responseHash: r[3],
      tag: r[4],
      lastUpdate: Number(r[5]),
    }
  } catch (err) {
    if (/unknown/i.test((err as Error).message ?? '')) return null
    throw err
  }
}
