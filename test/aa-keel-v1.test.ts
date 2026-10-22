// Actora Gateway — Keel v1（@keelcodes/sdk 2.3.x）适配层单测
//
// 覆盖三件不能出错的事：
//   1. 存量 policy_json → v1 SessionPolicy 的规范化（拒绝 v0 哨兵、大整数保真）
//   2. policyData 编码的可复现性（链上 commitment 必须逐字节一致）
//   3. agent / owner 两类 UserOp 的 nonce 通道与签名布局
import { describe, expect, it } from 'vitest'
import {
  UnsupportedPolicyError,
  buildAgentSessionOp,
  buildOwnerEnable,
  buildOwnerRevoke,
  kernelFactoryData,
  keelChainConfigFor,
  keelSessionValidatorFor,
  loadKeelSdk,
  normalizeSessionPolicy,
} from '../src/lib/aa-keel'

const SESSION_ID = `0x${'ab'.repeat(32)}`
const SIGNER = '0x2222222222222222222222222222222222222222'
const ACCOUNT = '0x1111111111111111111111111111111111111111'
const TARGET = '0x3333333333333333333333333333333333333333'
const SESSION_KEY = `0x${'11'.repeat(32)}`

const GAS = {
  callGasLimit: 100_000n,
  verificationGasLimit: 100_000n,
  preVerificationGas: 50_000n,
  maxFeePerGas: 2_000_000_000n,
  maxPriorityFeePerGas: 1_000_000_000n,
}

function rawPolicy(overrides: Record<string, unknown> = {}) {
  return {
    network: 'evm',
    sessionId: SESSION_ID,
    signer: SIGNER,
    validAfter: '0',
    validUntil: '1900000000',
    permissions: [
      {
        targets: [TARGET],
        selectors: [],
        valueLimit: '1000',
        countLimit: 3,
        dailyLimit: '5000',
        tokenLimits: [],
      },
    ],
    ...overrides,
  }
}

describe('Keel v1 policy 规范化', () => {
  it('字符串金额还原为 bigint，且字段顺序稳定', () => {
    const p = normalizeSessionPolicy(JSON.stringify(rawPolicy()))
    expect(p.sessionId).toBe(SESSION_ID)
    expect(p.validUntil).toBe(1_900_000_000n)
    expect(p.permissions[0].valueLimit).toBe(1000n)
    expect(p.permissions[0].dailyLimit).toBe(5000n)
    expect(p.permissions[0].countLimit).toBe(3)
    expect(Object.keys(p.permissions[0])).toEqual([
      'targets',
      'valueLimit',
      'countLimit',
      'dailyLimit',
    ])
  })

  it('拒绝 v0 的 allowAnyTransfer 哨兵（v1 不接受任意收款地址）', () => {
    const raw = rawPolicy({
      permissions: [{ targets: [], countLimit: 10, allowAnyTransfer: { maxPerTx: '1', maxDaily: '2' } }],
    })
    expect(() => normalizeSessionPolicy(raw)).toThrow(UnsupportedPolicyError)
    expect(() => normalizeSessionPolicy(raw)).toThrow(/allowAnyTransfer/)
  })

  it('拒绝空 targets（v1 的 toKeelRules 会抛错）', () => {
    expect(() => normalizeSessionPolicy(rawPolicy({ permissions: [{ targets: [] }] }))).toThrow(
      /no target/,
    )
  })
})

describe('policyData 编码', () => {
  it('同输入同输出，validUntil 变化则 commitment 变化', () => {
    const sdk = loadKeelSdk()
    const a = sdk.encodeKeelPolicyData(normalizeSessionPolicy(rawPolicy()))
    const b = sdk.encodeKeelPolicyData(normalizeSessionPolicy(rawPolicy()))
    const c = sdk.encodeKeelPolicyData(normalizeSessionPolicy(rawPolicy({ validUntil: '1900000001' })))
    expect(a).toBe(b)
    expect(c).not.toBe(a)
  })

  it('每条 target 生成一条 Rule', () => {
    const sdk = loadKeelSdk()
    const raw = rawPolicy({
      permissions: [
        { targets: [TARGET, ACCOUNT], valueLimit: '10', countLimit: 2, dailyLimit: '20' },
      ],
    })
    const rules = sdk.toKeelRules(normalizeSessionPolicy(raw))
    expect(rules).toHaveLength(2)
    expect(rules.map((r: any) => r.target)).toEqual([TARGET, ACCOUNT])
    expect(rules[0].maxCalls).toBe(2n)
  })
})

describe('UserOp 构造', () => {
  it('agent 侧：nonce 走 validator 通道，签名 = sessionId ‖ policyData ‖ sig', async () => {
    const sdk = loadKeelSdk()
    const policy = normalizeSessionPolicy(rawPolicy())
    const nonceKey = sdk.validatorNonceKey(keelSessionValidatorFor('base'), 0)
    const nonce = (nonceKey << 64n) | 1n

    const op = await buildAgentSessionOp({
      chain: 'base',
      account: ACCOUNT,
      policy,
      slot: 0,
      nonce,
      call: { target: TARGET, value: 0n, data: '0x' },
      sessionPrivateKey: SESSION_KEY,
      gas: GAS,
    })

    expect(op.sender).toBe(ACCOUNT)
    expect(op.nonce).toBe(nonce)
    const policyData: string = sdk.encodeKeelPolicyData(policy)
    expect(op.signature.startsWith(SESSION_ID)).toBe(true)
    expect(op.signature.slice(66, 66 + policyData.length - 2)).toBe(policyData.slice(2))
    // 尾部固定 65 字节 session key 签名
    expect(op.signature.length).toBe(2 + 64 + (policyData.length - 2) + 130)
  })

  it('owner 侧 enable：root nonce 通道，callData 原样透传', async () => {
    const enableCallData = '0xdeadbeef'
    const { op, userOpHash, account } = await buildOwnerEnable({
      chain: 'base',
      owner: SIGNER,
      account: ACCOUNT,
      enableCallData,
      slot: 0,
      nonce: 7n,
      gas: GAS,
    })
    expect(account).toBe(ACCOUNT)
    expect(op.callData).toBe(enableCallData)
    // 不能用 ENABLE 模式：这一笔由 root validator 验签
    expect(op.nonce).toBe(7n)
    expect(userOpHash).toMatch(/^0x[0-9a-f]{64}$/)
  })

  it('owner 侧 revoke：root nonce 通道，输出待签名草稿', async () => {
    const { op, userOpHash } = await buildOwnerRevoke({
      chain: 'base',
      account: ACCOUNT,
      slot: 0,
      sessionId: SESSION_ID,
      nonce: 9n,
      gas: GAS,
    })
    expect(op.nonce).toBe(9n)
    expect(op.callData.length).toBeGreaterThan(10)
    expect(userOpHash).toMatch(/^0x[0-9a-f]{64}$/)
  })

  it('首笔部署：factoryData 用 Kernel v3.1 的 5 参数 initialize', () => {
    const a = kernelFactoryData('base', SIGNER)
    const b = kernelFactoryData('base', SIGNER)
    expect(a.factory).toMatch(/^0x[0-9a-fA-F]{40}$/)
    expect(a.factoryData).toBe(b.factoryData)
    // 0x3c3b752b = initialize(bytes21,address,bytes,bytes,bytes[])（v3.1+）
    expect(a.factoryData).toContain('3c3b752b')
  })

  it('三链内置配置均给出 validator 与 bundler', () => {
    for (const chain of ['bsc', 'ethereum', 'base'] as const) {
      const cfg = keelChainConfigFor(chain)
      expect(cfg.sessionValidatorCopies).toHaveLength(1)
      expect(cfg.sessionHookCopies).toHaveLength(1)
      expect(cfg.bundlers?.[0]?.url).toContain(`/v1/bundler/${chain}`)
    }
  })
})
