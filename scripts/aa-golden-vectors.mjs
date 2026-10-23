// ============================================================================
// AA 黄金测试向量生成器（Batch 3 验收基线）
//
// 目的：把已退役的 @0xinfrax/aa-sdk 的确定性输出固化成 fixture：
//   - Kernel initialize / factoryData（地址派生输入）
//   - session enableData（5 参数 / 6 参数两条 ABI 路径）
//   - ENABLE-mode digest + 签名打包
//   - session 调用签名（onchain / payload 两种契约）
//   - userOpHash、nonce key、execute callData
//
// 生产 AA 栈已切 @keelcodes/sdk（见 src/lib/aa-keel.ts），本生成器只服务于
// 「复现冻结基线」，因此 @0xinfrax/aa-sdk@0.2.1 以 devDependency 精确固定，
// 不进入运行时依赖；test/aa-golden-vectors.test.ts 负责逐字节比对。
//
// 用法：node scripts/aa-golden-vectors.mjs [--write]
// ============================================================================

import { fileURLToPath, pathToFileURL } from 'node:url'
import { dirname, join } from 'node:path'
import { concat, keccak256 } from 'viem'
import {
  BUILTIN_CHAIN_DEFAULTS,
  PrivateKeySigner,
  KernelV3SessionDataBuilder,
  enableNonceKey,
  validatorNonceKey,
  encodeKernelFactoryData,
  encodeValidatorInstallData,
  encodeSessionPermissionsPayload,
  enableDigest,
  packEnableSignature,
  encodeExecute,
  buildUserOp,
  getUserOpHash,
  predictAccountAddress,
  VALIDATOR_HOOK_NONE,
  VALIDATOR_NO_HOOK_DATA,
  ANY_TRANSFER_SENTINEL,
  ENABLE_TYPEHASH,
  KERNEL_EIP712_NAME,
} from '@0xinfrax/aa-sdk'

const __dirname = dirname(fileURLToPath(import.meta.url))
const FIXTURE_PATH = join(__dirname, '..', 'test', 'fixtures', 'aa-golden-vectors.json')

// --- 固定输入（全部为测试专用，禁止用于任何真实账户）------------------------
const OWNER_KEY = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d'
const SESSION_KEY = '0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a'
const SALT = 0n
// 合成 sender：仅用于让 userOpHash / digest 可复现，不代表任何已部署账户。
const SENDER = '0x1111111111111111111111111111111111111111'
const ESCROW = '0x2222222222222222222222222222222222222222'
const USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913'
const SESSION_ID = `0x${'11'.repeat(32)}`
const CALL_SELECTOR = '0xabcdef01'
const VALID_UNTIL = 1767225600 // 2026-01-01T00:00:00Z
const GAS = {
  callGasLimit: 200000n,
  verificationGasLimit: 500000n,
  preVerificationGas: 21000n,
  maxFeePerGas: 1000000000n,
  maxPriorityFeePerGas: 1000000000n,
}

const CHAINS = {
  bsc: { ...BUILTIN_CHAIN_DEFAULTS.bsc, chainId: 56, chainAlias: 'bsc', rpcUrl: 'https://bsc-rpc.publicnode.com' },
  ethereum: { ...BUILTIN_CHAIN_DEFAULTS.ethereum, chainId: 1, chainAlias: 'ethereum', rpcUrl: 'https://ethereum-rpc.publicnode.com' },
  base: { ...BUILTIN_CHAIN_DEFAULTS.base, chainId: 8453, chainAlias: 'base', rpcUrl: 'https://base-rpc.publicnode.com' },
}

const simplePolicy = (signer) => ({
  sessionId: SESSION_ID,
  signer,
  validUntil: VALID_UNTIL,
  validAfter: 0,
  permissions: [
    {
      targets: [ESCROW],
      selectors: [CALL_SELECTOR],
      valueLimit: 1000000000000000n,
      countLimit: 3,
    },
  ],
})

const enhancedPolicy = (signer) => ({
  sessionId: SESSION_ID,
  signer,
  validUntil: VALID_UNTIL,
  validAfter: 0,
  permissions: [
    {
      targets: [ESCROW],
      selectors: [CALL_SELECTOR],
      valueLimit: 1000000000000000n,
      countLimit: 10,
      tokenLimits: [{ token: USDC, maxPerTx: 5000000n, maxDaily: 20000000n }],
      allowAnyTransfer: { maxPerTx: 1000000000000000n, maxDaily: 5000000000000000n },
    },
  ],
})

/** BigInt → 十进制字符串（JSON 可序列化） */
function j(v) {
  if (typeof v === 'bigint') return v.toString()
  if (Array.isArray(v)) return v.map(j)
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, j(x)]))
  return v
}

const selectorOf = (hex) => hex.slice(0, 10)

async function deriveSessionCase(name, chain, policy, ownerSigner, sessionSigner) {
  const module = chain.sessionModule
  const validationId = `0x01${module.slice(2).toLowerCase()}`
  const enableData = KernelV3SessionDataBuilder.enableData(policy)
  const installData = encodeValidatorInstallData(
    enableData,
    VALIDATOR_HOOK_NONE,
    VALIDATOR_NO_HOOK_DATA,
    chain.kernelVersion,
  )
  const executeSelector = selectorOf(encodeExecute(VALIDATOR_HOOK_NONE, 0n, '0x'))
  const currentNonce = 0

  // 模拟 EntryPoint.getNonce(account, key) 在 sequence=0 时的返回值：key << 64
  const enableNonce = enableNonceKey(module, 0)
  const opNonce = enableNonce << 64n
  const op = buildUserOp({
    sender: SENDER,
    nonce: opNonce,
    call: { target: SENDER, value: 0n, data: '0x' },
    gas: GAS,
  })

  const digest = enableDigest({
    account: SENDER,
    chainId: chain.chainId,
    validationId,
    currentNonce,
    validatorData: enableData,
    hookData: VALIDATOR_NO_HOOK_DATA,
    selectorData: executeSelector,
    eip712Version: chain.kernelVersion,
  })
  const userOpHash = getUserOpHash(op, chain.entryPoint, chain.chainId)
  const enableSig = await ownerSigner.signUserOp(digest)

  const payloadMode = chain.sessionSigMode === 'payload'
  const permissionsPayload = payloadMode ? encodeSessionPermissionsPayload(policy) : undefined
  const permissionsHash = permissionsPayload ? keccak256(permissionsPayload) : undefined
  const sessionDigest = payloadMode
    ? keccak256(concat([userOpHash, permissionsHash]))
    : userOpHash
  const sessionSig = await sessionSigner.signUserOp(sessionDigest)
  const userOpSigFull = payloadMode
    ? concat([SESSION_ID, permissionsPayload, sessionSig])
    : concat([SESSION_ID, sessionSig])

  const packedSignature = packEnableSignature({
    hook: VALIDATOR_HOOK_NONE,
    validatorData: enableData,
    hookData: VALIDATOR_NO_HOOK_DATA,
    executeSelector,
    enableSig,
    userOpSig: userOpSigFull,
  })

  const normalCallData = encodeExecute(ESCROW, 123n, CALL_SELECTOR)

  return {
    name,
    chain: chain.chainAlias,
    chainId: chain.chainId,
    kernelVersion: chain.kernelVersion,
    sessionSigMode: chain.sessionSigMode,
    module,
    entryPoint: chain.entryPoint,
    factory: chain.kernelFactory,
    policy,
    expected: {
      enableDataSelector: selectorOf(enableData),
      enableData,
      installData,
      validationId,
      executeSelector,
      enableNonceKey: enableNonce,
      validatorNonceKey: validatorNonceKey(module, 0),
      opNonce,
      userOpHash,
      enableDigest: digest,
      enableSig,
      permissionsPayload: permissionsPayload ?? null,
      permissionsHash: permissionsHash ?? null,
      sessionSig,
      userOpSignature: userOpSigFull,
      packedSignature,
      normalCallData,
    },
  }
}

/** 生成全部向量（纯确定性；predictedAddress 默认 null，加 --resolve-addresses 时在线核验） */
export async function deriveVectors(options = {}) {
  const ownerSigner = new PrivateKeySigner(OWNER_KEY)
  const sessionSigner = new PrivateKeySigner(SESSION_KEY)

  const addressDerivation = Object.values(CHAINS).map((chain) => {
    const { factory, factoryData } = encodeKernelFactoryData(
      chain,
      ownerSigner.address,
      SALT,
      chain.kernelVersion,
    )
    return {
      chain: chain.chainAlias,
      chainId: chain.chainId,
      kernelVersion: chain.kernelVersion,
      factory,
      owner: ownerSigner.address,
      salt: SALT,
      factoryData,
      // 地址由 factory.getAddress(data, salt) 在线核验；factoryData 是离线可复现的权威向量。
      predictedAddress: null,
    }
  })

  if (options.resolveAddresses) {
    for (const entry of addressDerivation) {
      const chain = CHAINS[entry.chain]
      try {
        const address = await Promise.race([
          predictAccountAddress({ chainConfig: chain, owner: ownerSigner, salt: SALT }),
          new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 10000)),
        ])
        entry.predictedAddress = address
      } catch (err) {
        console.warn(`[aa-golden-vectors] ${entry.chain} address unresolved: ${err.message}`)
      }
    }
  }

  const cases = []
  cases.push(await deriveSessionCase('bsc-simple', CHAINS.bsc, simplePolicy(sessionSigner.address), ownerSigner, sessionSigner))
  cases.push(await deriveSessionCase('bsc-enhanced', CHAINS.bsc, enhancedPolicy(sessionSigner.address), ownerSigner, sessionSigner))
  cases.push(await deriveSessionCase('ethereum-enhanced', CHAINS.ethereum, enhancedPolicy(sessionSigner.address), ownerSigner, sessionSigner))
  cases.push(await deriveSessionCase('base-enhanced', CHAINS.base, enhancedPolicy(sessionSigner.address), ownerSigner, sessionSigner))

  return j({
    meta: {
      purpose: 'Batch 3 aa-core 逐字节兼容基线（来源：@0xinfrax/aa-sdk 0.2.1）',
      warning: '固定测试私钥，仅用于向量生成，禁止用于任何真实账户或资金',
      addressResolution: 'predictedAddress 由 factory.getAddress(data, salt) 在线核验，RPC 不可达时为 null；factoryData 为离线权威向量',
      enableTypehash: ENABLE_TYPEHASH,
      eip712Name: KERNEL_EIP712_NAME,
      anyTransferSentinel: ANY_TRANSFER_SENTINEL,
      generatedAt: new Date().toISOString(),
    },
    constants: {
      ownerPrivateKey: OWNER_KEY,
      sessionPrivateKey: SESSION_KEY,
      owner: ownerSigner.address,
      sessionKey: sessionSigner.address,
      salt: SALT,
      sender: SENDER,
      escrow: ESCROW,
      usdc: USDC,
      sessionId: SESSION_ID,
      callSelector: CALL_SELECTOR,
      validUntil: VALID_UNTIL,
      gas: GAS,
    },
    addressDerivation,
    sessionCases: cases,
  })
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href
if (isMain) {
  const vectors = await deriveVectors({ resolveAddresses: process.argv.includes('--resolve-addresses') })
  if (process.argv.includes('--write')) {
    const { writeFileSync, mkdirSync } = await import('node:fs')
    mkdirSync(dirname(FIXTURE_PATH), { recursive: true })
    writeFileSync(FIXTURE_PATH, `${JSON.stringify(vectors, null, 2)}\n`)
    console.log(`wrote ${FIXTURE_PATH}`)
  } else {
    console.log(JSON.stringify(vectors, null, 2))
  }
}

export { FIXTURE_PATH, OWNER_KEY, SESSION_KEY }
