// ---------------------------------------------------------------------------
// verifyErc20PaymentTo —— ERC-20 直付校验（以 Transfer 事件为准）
// ---------------------------------------------------------------------------
// 同一笔交易可能含多条 Transfer（手续费、找零、多收款方）：只累加
// `log.address == token` 且 `to == payTo` 的部分；付款方取第一条命中。
// ---------------------------------------------------------------------------
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { encodeAbiParameters, encodeEventTopics, parseAbi } from 'viem'

const receiptMock = vi.hoisted(() => vi.fn())
const creditMock = vi.hoisted(() => vi.fn())

const TOKEN = '0xusdc000000000000000000000000000000000001'
const OTHER_TOKEN = '0xevil000000000000000000000000000000000009'
const PAYEE = '0x2222222222222222222222222222222222222222'
const OTHER_PAYEE = '0x9999999999999999999999999999999999999999'
const PAYER = '0x3333333333333333333333333333333333333333'
const OTHER_PAYER = '0x4444444444444444444444444444444444444444'
const TX = '0x' + 'ab'.repeat(32)

vi.mock('../src/services/payments-bridge', () => ({ actoraPaymentStore: { credit: creditMock } }))
vi.mock('../src/services/chain-data-reader', () => ({
  log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}))
vi.mock('viem', async (importOriginal) => {
  const actual = await importOriginal<typeof import('viem')>()
  return { ...actual, createPublicClient: () => ({ getTransactionReceipt: receiptMock }) }
})

import { verifyErc20PaymentTo } from '../src/services/x402-direct'

const transferAbi = parseAbi(['event Transfer(address indexed from, address indexed to, uint256 value)'])

function transferLog(address: string, from: string, to: string, value: bigint) {
  return {
    address,
    topics: encodeEventTopics({ abi: transferAbi, eventName: 'Transfer', args: { from, to } }),
    data: encodeAbiParameters([{ type: 'uint256' }], [value]),
  } as any
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('verifyErc20PaymentTo', () => {
  it('只累加 token → payTo 的 Transfer，并落幂等回执', async () => {
    receiptMock.mockResolvedValue({
      status: 'success',
      logs: [
        transferLog(TOKEN, PAYER, PAYEE, 600n),
        transferLog(TOKEN, PAYER, PAYEE, 400n),
        transferLog(TOKEN, PAYER, OTHER_PAYEE, 99n),
        // 其他代币合约的 Transfer 不得计入
        transferLog(OTHER_TOKEN, OTHER_PAYER, PAYEE, 500n),
      ],
    })

    await expect(verifyErc20PaymentTo(TX, 'bsc', TOKEN, PAYEE)).resolves.toBe(1000n)

    expect(creditMock).toHaveBeenCalledWith({
      reference: TX.toLowerCase(),
      payer: PAYER.toLowerCase(),
      amountWei: '1000',
      asset: TOKEN,
      chainId: 56,
    })
  })

  it('到账不足 minUnits → null 且不落账', async () => {
    receiptMock.mockResolvedValue({ status: 'success', logs: [transferLog(TOKEN, PAYER, PAYEE, 999n)] })

    await expect(verifyErc20PaymentTo(TX, 'bsc', TOKEN, PAYEE, 1000n)).resolves.toBeNull()
    expect(creditMock).not.toHaveBeenCalled()
  })

  it('没有打到 payTo 的 Transfer → null', async () => {
    receiptMock.mockResolvedValue({ status: 'success', logs: [transferLog(TOKEN, PAYER, OTHER_PAYEE, 1000n)] })

    await expect(verifyErc20PaymentTo(TX, 'bsc', TOKEN, PAYEE)).resolves.toBeNull()
    expect(creditMock).not.toHaveBeenCalled()
  })

  it('交易失败（reverted）→ null', async () => {
    receiptMock.mockResolvedValue({ status: 'reverted', logs: [transferLog(TOKEN, PAYER, PAYEE, 1000n)] })

    await expect(verifyErc20PaymentTo(TX, 'bsc', TOKEN, PAYEE)).resolves.toBeNull()
  })

  it('取不到回执（RPC 失败）→ null 而不是抛错', async () => {
    receiptMock.mockRejectedValue(new Error('rpc down'))

    await expect(verifyErc20PaymentTo(TX, 'bsc', TOKEN, PAYEE)).resolves.toBeNull()
  })
})
