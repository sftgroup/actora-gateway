// ---------------------------------------------------------------------------
// Actora Gateway — 执行证明（signed-manifest-v1）
// ---------------------------------------------------------------------------
// B1 阶段方案：不依赖 TEE 硬件，用「执行清单 + EIP-712 签名 + 链上哈希锚定」
// 提供防篡改的执行记录。
//
// 信任模型（必须在对外材料中如实标注）：
//   * 能证明：签名者确认「这份清单对应这次执行」，任何字段被改动都可检测；
//   * 不能证明：平台没有伪造清单；远程 LLM 的真实推理过程。
//   因此 tag 固定为 `signed-manifest-v1`，不得表述为 TEE / 可验证 AI 推理。
//
// 链上映射（ValidationRegistryUpgradeable）：
//   * validationRequest(requestHash)  → requestHashOf(manifest)（执行前可算）
//   * validationResponse(responseHash) → manifestHashOf(manifest)（执行后产出）
//   * tag 字段写 `signed-manifest-v1`
// ---------------------------------------------------------------------------

import {
  keccak256,
  toBytes,
  verifyTypedData,
  type Address,
  type Hex,
} from 'viem'
import { privateKeyToAccount } from 'viem/accounts'

export const PROOF_TAG = 'signed-manifest-v1' as const

const PROOF_DOMAIN_NAME = 'ActoraExecutionProof'
const PROOF_DOMAIN_VERSION = '1'

const PROOF_TYPES = {
  ExecutionProof: [{ name: 'manifestHash', type: 'bytes32' }],
} as const

const HEX32 = /^0x[0-9a-fA-F]{64}$/

export interface ExecutionToolCall {
  name: string
  argsHash: Hex
  resultHash: Hex
}

/** 执行清单：既有执行前可确定的承诺，也有执行后产出的结果。 */
export interface ExecutionManifest {
  agentId: number
  chainId: number
  taskId: string
  inputHash: Hex
  codeHash: Hex
  outputHash: Hex
  modelId: string
  toolCalls: ExecutionToolCall[]
  nonce: Hex
  issuedAt: number
  expiresAt: number
}

export interface ExecutionProofBundle {
  tag: typeof PROOF_TAG
  /** 执行前提交给 validationRequest 的哈希。 */
  requestHash: Hex
  /** 执行后提交给 validationResponse 的哈希。 */
  manifestHash: Hex
  manifest: ExecutionManifest
  signature: Hex
  signer: Address
}

export type ProofVerifyReason =
  | 'bad-tag'
  | 'bad-manifest'
  | 'request-hash-mismatch'
  | 'manifest-hash-mismatch'
  | 'expired'
  | 'bad-signature'
  | 'signer-mismatch'

export interface ProofVerifyResult {
  valid: boolean
  reason?: ProofVerifyReason
}

/**
 * 稳定序列化：对象键递归排序，数组保持原顺序。
 * 保证同一语义的清单在任何语言/进程中得到同一哈希。
 */
export function canonicalize(value: unknown): string {
  if (value === null) return 'null'
  if (Array.isArray(value)) return `[${value.map(canonicalize).join(',')}]`
  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>
    const keys = Object.keys(obj)
      .filter((k) => obj[k] !== undefined)
      .sort()
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalize(obj[k])}`).join(',')}}`
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error('canonicalize: non-finite number')
    return String(value)
  }
  if (typeof value === 'string' || typeof value === 'boolean') {
    return JSON.stringify(value)
  }
  throw new Error(`canonicalize: unsupported type ${typeof value}`)
}

function assertHex32(name: string, value: string): void {
  if (!HEX32.test(value)) throw new Error(`${name} must be a 32-byte hex string`)
}

function assertManifest(manifest: ExecutionManifest): void {
  if (!Number.isInteger(manifest.agentId) || manifest.agentId < 0) {
    throw new Error('agentId must be a non-negative integer')
  }
  if (!Number.isInteger(manifest.chainId) || manifest.chainId <= 0) {
    throw new Error('chainId must be a positive integer')
  }
  if (!manifest.taskId) throw new Error('taskId is required')
  if (typeof manifest.modelId !== 'string') throw new Error('modelId must be a string')
  if (!Number.isFinite(manifest.issuedAt) || !Number.isFinite(manifest.expiresAt)) {
    throw new Error('issuedAt / expiresAt must be finite numbers')
  }
  if (manifest.expiresAt <= manifest.issuedAt) {
    throw new Error('expiresAt must be greater than issuedAt')
  }
  assertHex32('inputHash', manifest.inputHash)
  assertHex32('codeHash', manifest.codeHash)
  assertHex32('outputHash', manifest.outputHash)
  assertHex32('nonce', manifest.nonce)
  if (!Array.isArray(manifest.toolCalls)) throw new Error('toolCalls must be an array')
  for (const call of manifest.toolCalls) {
    if (!call.name) throw new Error('toolCalls[].name is required')
    assertHex32('toolCalls[].argsHash', call.argsHash)
    assertHex32('toolCalls[].resultHash', call.resultHash)
  }
}

/** 执行前承诺：不含输出与工具结果，可在执行前算好并上链。 */
export function requestHashOf(manifest: ExecutionManifest): Hex {
  const commitment = {
    tag: PROOF_TAG,
    agentId: manifest.agentId,
    chainId: manifest.chainId,
    taskId: manifest.taskId,
    inputHash: manifest.inputHash,
    codeHash: manifest.codeHash,
    modelId: manifest.modelId,
    nonce: manifest.nonce,
    expiresAt: manifest.expiresAt,
  }
  return keccak256(toBytes(canonicalize(commitment)))
}

/** 执行后哈希：覆盖清单全部字段（含输出、工具调用、签发时间）。 */
export function manifestHashOf(manifest: ExecutionManifest): Hex {
  return keccak256(toBytes(canonicalize({ tag: PROOF_TAG, ...manifest })))
}

function typedDataFor(manifest: ExecutionManifest, manifestHash: Hex) {
  return {
    domain: {
      name: PROOF_DOMAIN_NAME,
      version: PROOF_DOMAIN_VERSION,
      chainId: manifest.chainId,
    },
    types: PROOF_TYPES,
    primaryType: 'ExecutionProof' as const,
    message: { manifestHash },
  }
}

/** 生成证明包：清单 + requestHash + manifestHash + 签名。 */
export async function createProofBundle(
  manifest: ExecutionManifest,
  privateKey: Hex,
): Promise<ExecutionProofBundle> {
  assertManifest(manifest)
  const manifestHash = manifestHashOf(manifest)
  const account = privateKeyToAccount(privateKey)
  const signature = await account.signTypedData(typedDataFor(manifest, manifestHash))
  return {
    tag: PROOF_TAG,
    requestHash: requestHashOf(manifest),
    manifestHash,
    manifest,
    signature,
    signer: account.address,
  }
}

/**
 * 验证证明包：标签、哈希一致性、有效期、签名与签名者。
 * @param expectedSigner 期望的 validator 地址；不传则以包内 signer 为准（仅做完整性校验）。
 * @param nowSec 当前时间（秒），便于测试注入。
 */
export async function verifyProofBundle(
  bundle: ExecutionProofBundle,
  expectedSigner?: Address,
  nowSec: number = Math.floor(Date.now() / 1000),
): Promise<ProofVerifyResult> {
  if (!bundle || bundle.tag !== PROOF_TAG) return { valid: false, reason: 'bad-tag' }

  try {
    assertManifest(bundle.manifest)
  } catch {
    return { valid: false, reason: 'bad-manifest' }
  }

  if (bundle.manifest.expiresAt <= nowSec) return { valid: false, reason: 'expired' }

  const requestHash = requestHashOf(bundle.manifest)
  if (requestHash.toLowerCase() !== bundle.requestHash.toLowerCase()) {
    return { valid: false, reason: 'request-hash-mismatch' }
  }

  const manifestHash = manifestHashOf(bundle.manifest)
  if (manifestHash.toLowerCase() !== bundle.manifestHash.toLowerCase()) {
    return { valid: false, reason: 'manifest-hash-mismatch' }
  }

  if (expectedSigner && expectedSigner.toLowerCase() !== bundle.signer.toLowerCase()) {
    return { valid: false, reason: 'signer-mismatch' }
  }

  try {
    const ok = await verifyTypedData({
      address: bundle.signer,
      ...typedDataFor(bundle.manifest, manifestHash),
      signature: bundle.signature,
    })
    return ok ? { valid: true } : { valid: false, reason: 'bad-signature' }
  } catch {
    return { valid: false, reason: 'bad-signature' }
  }
}
