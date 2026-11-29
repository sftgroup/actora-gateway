// ---------------------------------------------------------------------------
// Actora Gateway — Keel WaaS 客户端契约测试（真实适配器 + Fake）
// 覆盖：SDK 参数映射、流水归一化、Fake 的建址/入账/归集行为。
// ---------------------------------------------------------------------------
import { describe, it, expect, beforeEach, vi } from 'vitest'

const sdk = vi.hoisted(() => {
  const wallet = {
    create: vi.fn(),
    address: vi.fn(),
    transactions: vi.fn(),
    send: vi.fn(),
  }
  const Keel = vi.fn(function (this: { wallet: typeof wallet }) {
    this.wallet = wallet
  })
  return { wallet, Keel }
})

vi.mock('@keelcodes/sdk', () => ({ default: sdk.Keel }))
vi.mock('../src/config', () => ({
  config: {
    keelWalletApiKey: '',
    keelBaseUrl: 'https://keel.test',
    keelRpcBaseUrl: 'https://rpc.keel.test',
  },
}))

import {
  createKeelWalletClient,
  normalizeKeelTransactions,
} from '../src/services/keel-wallet'
import { createFakeKeelWalletClient } from '../src/services/fake-keel-wallet'

const ADDRESS = '0xaaaabbbbccccddddeeeeffff0000111122223333'
const TOKEN = '0x8ac76a51cc950d9822d68b83fe1ad97b32cd580d'
const TX = `0x${'ab'.repeat(32)}`

beforeEach(() => {
  vi.clearAllMocks()
})

describe('createKeelWalletClient', () => {
  it('未配置 API Key 时构造即失败', () => {
    expect(() => createKeelWalletClient()).toThrow('KEEL_WALLET_API_KEY')
  })

  it('createWallet 走 type=waas 并透传 reference', async () => {
    sdk.wallet.create.mockResolvedValue({ walletId: 'w_1', address: ADDRESS.toUpperCase().replace('0X', '0x') })
    const client = createKeelWalletClient({ apiKey: 'sk_wallet_test' })

    const result = await client.createWallet({ chain: 'bsc', reference: 'intent:plan-1' })

    expect(sdk.Keel).toHaveBeenCalledWith({
      apiKey: 'sk_wallet_test',
      baseUrl: 'https://keel.test',
      rpcBaseUrl: 'https://rpc.keel.test',
    })
    expect(sdk.wallet.create).toHaveBeenCalledWith({
      type: 'waas',
      chain: 'bsc',
      reference: 'intent:plan-1',
    })
    expect(result).toEqual({ walletId: 'w_1', address: ADDRESS })
  })

  it('address 兼容嵌套响应并小写', async () => {
    sdk.wallet.address.mockResolvedValue({ data: { address: ADDRESS.toUpperCase() } })
    const client = createKeelWalletClient({ apiKey: 'sk_wallet_test' })

    await expect(client.address('bsc')).resolves.toBe(ADDRESS)
  })

  it('transactions 归一化 camelCase / snake_case 并丢弃无效条目', async () => {
    sdk.wallet.transactions.mockResolvedValue({
      data: {
        transactions: [
          {
            tx_hash: TX.toUpperCase().replace('0X', '0x'),
            log_index: 3,
            from_address: ADDRESS.toUpperCase(),
            to_address: ADDRESS,
            token_address: TOKEN,
            value: '1500000',
            confirmations: 18,
          },
          {
            txHash: TX,
            to: ADDRESS,
            token: 'native',
            amount: '1000',
          },
          { tx_hash: '0xdead', to: ADDRESS, amount: '1' },
          { tx_hash: TX, to: ADDRESS },
        ],
      },
    })
    const client = createKeelWalletClient({ apiKey: 'sk_wallet_test' })

    const rows = await client.transactions({ chain: 'bsc', limit: 50 })

    expect(sdk.wallet.transactions).toHaveBeenCalledWith({ chain: 'bsc', nc: true, limit: 50 })
    expect(rows).toEqual([
      {
        chain: 'bsc',
        txHash: TX,
        logIndex: 3,
        from: ADDRESS,
        to: ADDRESS,
        token: TOKEN,
        amount: '1500000',
        confirmations: 18,
        blockNumber: null,
      },
      {
        chain: 'bsc',
        txHash: TX,
        logIndex: 0,
        from: '',
        to: ADDRESS,
        token: 'NATIVE',
        amount: '1000',
        confirmations: 0,
        blockNumber: null,
      },
    ])
  })

  it('send 透传 tokenAddress / reference 并返回 txHash', async () => {
    sdk.wallet.send.mockResolvedValue({ txHash: TX, status: 'submitted' })
    const client = createKeelWalletClient({ apiKey: 'sk_wallet_test' })

    await expect(
      client.send({
        walletId: 'w_1',
        to: ADDRESS,
        amount: '1500000',
        chain: 'bsc',
        tokenAddress: TOKEN,
        reference: 'sweep:plan-1:1',
      }),
    ).resolves.toEqual({ txHash: TX, status: 'submitted' })

    expect(sdk.wallet.send).toHaveBeenCalledWith({
      walletId: 'w_1',
      to: ADDRESS,
      amount: '1500000',
      chain: 'bsc',
      tokenAddress: TOKEN,
      reference: 'sweep:plan-1:1',
    })
  })

  it('send 缺 txHash 视为失败', async () => {
    sdk.wallet.send.mockResolvedValue({ status: 'submitted' })
    const client = createKeelWalletClient({ apiKey: 'sk_wallet_test' })

    await expect(
      client.send({ walletId: 'w_1', to: ADDRESS, amount: '1', chain: 'bsc' }),
    ).rejects.toThrow('no txHash')
  })
})

describe('normalizeKeelTransactions', () => {
  it('支持顶层数组与空响应', () => {
    expect(normalizeKeelTransactions([], 'bsc')).toEqual([])
    expect(normalizeKeelTransactions(null, 'bsc')).toEqual([])
    expect(normalizeKeelTransactions({ unexpected: true }, 'bsc')).toEqual([])
  })
})

describe('createFakeKeelWalletClient', () => {
  it('同一 reference 幂等，不同 reference 地址不同', async () => {
    const fake = createFakeKeelWalletClient()

    const a = await fake.createWallet({ chain: 'bsc', reference: 'intent:1' })
    const again = await fake.createWallet({ chain: 'bsc', reference: 'intent:1' })
    const b = await fake.createWallet({ chain: 'bsc', reference: 'intent:2' })

    expect(again).toEqual(a)
    expect(b.address).not.toBe(a.address)
    expect(a.address).toMatch(/^0x[0-9a-f]{40}$/)
    expect(fake.wallets()).toHaveLength(2)
  })

  it('同一 reference 换链直接失败（地址复用风险）', async () => {
    const fake = createFakeKeelWalletClient()
    await fake.createWallet({ chain: 'bsc', reference: 'intent:1' })

    await expect(fake.createWallet({ chain: 'ethereum', reference: 'intent:1' })).rejects.toThrow(
      'already bound to bsc',
    )
  })

  it('address 返回最近创建的该链钱包', async () => {
    const fake = createFakeKeelWalletClient()
    const wallet = await fake.createWallet({ chain: 'bsc', reference: 'intent:1' })

    await expect(fake.address('bsc')).resolves.toBe(wallet.address)
    await expect(fake.address('ethereum')).rejects.toThrow('no fake wallet')
  })

  it('simulateDeposit 可按链拉取入账流水', async () => {
    const fake = createFakeKeelWalletClient()
    const wallet = await fake.createWallet({ chain: 'bsc', reference: 'intent:1' })

    fake.simulateDeposit({ to: wallet.address.toUpperCase(), token: TOKEN, amount: '1500000' })
    fake.simulateDeposit({ to: wallet.address, token: TOKEN, amount: '1', chain: 'ethereum' })

    const bsc = await fake.transactions({ chain: 'bsc' })
    expect(bsc).toHaveLength(1)
    expect(bsc[0]).toMatchObject({ to: wallet.address, token: TOKEN, amount: '1500000', confirmations: 20 })
  })

  it('send 按 reference 幂等并记录转账', async () => {
    const fake = createFakeKeelWalletClient()
    const wallet = await fake.createWallet({ chain: 'bsc', reference: 'intent:1' })

    const first = await fake.send({
      walletId: wallet.walletId,
      to: ADDRESS,
      amount: '1500000',
      chain: 'bsc',
      tokenAddress: TOKEN,
      reference: 'sweep:intent:1:1',
    })
    const second = await fake.send({
      walletId: wallet.walletId,
      to: ADDRESS,
      amount: '1500000',
      chain: 'bsc',
      tokenAddress: TOKEN,
      reference: 'sweep:intent:1:1',
    })

    expect(second).toEqual(first)
    expect(first.txHash).toMatch(/^0x[0-9a-f]{64}$/)
    expect(fake.transfers()).toHaveLength(1)
  })
})
