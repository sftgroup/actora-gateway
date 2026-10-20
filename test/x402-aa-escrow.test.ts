// Actora Gateway — x402 AA（ERC-4337）escrow 入账兜底单测。
// 背景：上游引擎的 verify 全部建立在 EOA 外层交易语义上（tx.to == payTo|escrow），
// App 走 Kernel 智能账户 + bundler 时外层 to 是 EntryPoint → 三条路径全落空。
// 覆盖：引擎命中直通（不触碰 escrow）/ 引擎落空后按 `Deposited` 事件入账（payer 取事件
// user，即智能账户）/ 非原生币 / 金额不足 / 交易失败 / 无事件 / 未配置 escrow 的各降级。
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { encodeAbiParameters, encodeEventTopics, parseAbi } from 'viem'

const verifyPaymentMock = vi.hoisted(() => vi.fn())
const creditMock = vi.hoisted(() => vi.fn())
const receiptMock = vi.hoisted(() => vi.fn())

const ESCROW = '0x8bf8ffee86f1d4a160f0953eb13bedcbf99eaf9e'
const ZERO = '0x0000000000000000000000000000000000000000'
const SMART_ACCOUNT = '0xaa11bb22cc33dd44ee55ff66aa77bb88cc99dd00'
const PRICE = 1_000_000_000_000_000n // X402_PRICE_WEI = 1e15
const TX = '0xDeAdBeEf00000000000000000000000000000000000000000000000000000001'

vi.mock('../src/config', () => ({
  config: {
    rpcUrlBsc: 'https://rpc-bsc.test',
    chainIdBsc: 56,
    rpcUrlEthereum: 'https://rpc-eth.test',
    chainIdEthereum: 1,
    rpcUrlBase: 'https://rpc-base.test',
    chainIdBase: 8453,
    rpcUrl: 'https://sepolia.test',
    chainId: 11155111,
    x402EscrowAddressSepolia: '0x8bf8ffee86f1d4a160f0953eb13bedcbf99eaf9e',
    x402EscrowAddressBsc: '0x8bf8ffee86f1d4a160f0953eb13bedcbf99eaf9e',
  },
}))

vi.mock('../src/services/payments', () => ({
  paymentsService: {
    // payments 0.3.0：verifyPayment 下沉到 X402Adapter.verifyAndCredit。
    x402: { chain: () => 'bsc', priceWei: () => PRICE, verifyAndCredit: verifyPaymentMock },
  },
}))

vi.mock('../src/services/payments-bridge', () => ({
  actoraPaymentStore: { credit: creditMock },
}))

vi.mock('../src/services/chain-data-reader', () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}))

vi.mock('viem', async (importOriginal) => {
  const actual = await importOriginal<typeof import('viem')>()
  return {
    ...actual,
    createPublicClient: () => ({ getTransactionReceipt: receiptMock }),
  }
})

import { verifyAndCredit } from '../src/services/x402'
import { config } from '../src/config'

const depositAbi = parseAbi(['event Deposited(address indexed user, uint256 amount, address token)'])

/** 构造 escrow 合约发出的 Deposited 日志（user 为 indexed → topics[1]）。 */
function depositLog(user: string, amount: bigint, token = ZERO, address = ESCROW) {
  return {
    address,
    topics: encodeEventTopics({ abi: depositAbi, eventName: 'Deposited', args: { user } }),
    data: encodeAbiParameters([{ type: 'uint256' }, { type: 'address' }], [amount, token]),
  } as any
}

beforeEach(() => {
  vi.clearAllMocks()
  config.x402EscrowAddressBsc = ESCROW
  verifyPaymentMock.mockResolvedValue(null)
  receiptMock.mockResolvedValue({ status: 'success', logs: [depositLog(SMART_ACCOUNT, PRICE)] })
})

describe('verifyAndCredit — 引擎优先', () => {
  it('引擎命中时直接返回，不再读链/不重复入账', async () => {
    verifyPaymentMock.mockResolvedValue({ creditedWei: '12345' })
    expect(await verifyAndCredit(TX, 'bsc')).toBe(12345n)
    expect(receiptMock).not.toHaveBeenCalled()
    expect(creditMock).not.toHaveBeenCalled()
  })
})

describe('verifyAndCredit — AA escrow 兜底', () => {
  it('UserOp 内层 escrow 入金：按 Deposited 事件入账，payer 取事件 user（智能账户）', async () => {
    expect(await verifyAndCredit(TX, 'bsc')).toBe(PRICE)
    expect(creditMock).toHaveBeenCalledTimes(1)
    expect(creditMock).toHaveBeenCalledWith({
      reference: TX.toLowerCase(),
      payer: SMART_ACCOUNT.toLowerCase(),
      amountWei: PRICE.toString(),
      asset: ZERO,
      chainId: 56,
    })
  })

  it('入账金额可以大于单次价格（订阅价高于 x402 单次价）', async () => {
    const plan = 10n ** 18n
    receiptMock.mockResolvedValue({ status: 'success', logs: [depositLog(SMART_ACCOUNT, plan)] })
    expect(await verifyAndCredit(TX, 'bsc')).toBe(plan)
    expect(creditMock.mock.calls[0][0].amountWei).toBe(plan.toString())
  })

  it('sepolia 链取对应 chainId', async () => {
    expect(await verifyAndCredit(TX, 'sepolia')).toBe(PRICE)
    expect(creditMock.mock.calls[0][0].chainId).toBe(11155111)
  })

  it('ERC20 入金不入账（交回上游 stablecoin 路径）', async () => {
    receiptMock.mockResolvedValue({
      status: 'success',
      logs: [depositLog(SMART_ACCOUNT, PRICE, '0x1111111111111111111111111111111111111111')],
    })
    expect(await verifyAndCredit(TX, 'bsc')).toBeNull()
    expect(creditMock).not.toHaveBeenCalled()
  })

  it('金额低于单次价格不入账', async () => {
    receiptMock.mockResolvedValue({ status: 'success', logs: [depositLog(SMART_ACCOUNT, PRICE - 1n)] })
    expect(await verifyAndCredit(TX, 'bsc')).toBeNull()
    expect(creditMock).not.toHaveBeenCalled()
  })

  it('交易失败 / 无回执 / 无 Deposited 事件均不入账', async () => {
    receiptMock.mockResolvedValue({ status: 'reverted', logs: [depositLog(SMART_ACCOUNT, PRICE)] })
    expect(await verifyAndCredit(TX, 'bsc')).toBeNull()

    receiptMock.mockResolvedValue(null)
    expect(await verifyAndCredit(TX, 'bsc')).toBeNull()

    receiptMock.mockResolvedValue({ status: 'success', logs: [] })
    expect(await verifyAndCredit(TX, 'bsc')).toBeNull()
    expect(creditMock).not.toHaveBeenCalled()
  })

  it('别的合约发出的同名事件不算（伪造不了 escrow 的地址）', async () => {
    receiptMock.mockResolvedValue({
      status: 'success',
      logs: [depositLog(SMART_ACCOUNT, PRICE, ZERO, '0x2222222222222222222222222222222222222222')],
    })
    expect(await verifyAndCredit(TX, 'bsc')).toBeNull()
    expect(creditMock).not.toHaveBeenCalled()
  })

  it('未配置 escrow 时不读链、直接判否', async () => {
    config.x402EscrowAddressBsc = ''
    expect(await verifyAndCredit(TX, 'bsc')).toBeNull()
    expect(receiptMock).not.toHaveBeenCalled()
  })

  it('读链异常被吞掉并返回 null（不冒泡打断调用方）', async () => {
    receiptMock.mockRejectedValue(new Error('rpc down'))
    expect(await verifyAndCredit(TX, 'bsc')).toBeNull()
  })
})
