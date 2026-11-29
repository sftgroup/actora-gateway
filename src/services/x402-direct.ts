// ---------------------------------------------------------------------------
// Actora Gateway — 直付收款方的 x402 校验（平台不经手）
// ---------------------------------------------------------------------------
// 引擎的 `verifyAndCredit` 只认「平台 collector / escrow」为收款方（配置在
// X402_PAY_TO / X402_*_PAY_TO）。放开「钱直达开发者」后，收款方变成
// `agents.payout_address`，需要一条不依赖 collector 配置的校验：
//
//   1) 取交易 + 回执，要求 status=success；
//   2) `tx.to` 必须等于约定的 payTo（原生币直转，不接受内部调用）；
//   3) `tx.value` 不低于下限（订阅价由 payments-bridge 再校验一次）；
//   4) 落 `x402_payments`（tx_hash 幂等）作为回执，供订阅登记读取 payer。
//
// 原生币走 `tx.to`；ERC-20 走 `Transfer` 事件（to == payTo）。escrow 通道
// （收款方是平台托管金库）由 `x402.ts` 的 Deposited 事件校验负责。
// ---------------------------------------------------------------------------

import { createPublicClient, parseAbi, parseEventLogs } from 'viem'
import { NATIVE_ASSET } from '@keelcodes/payments'
import { CHAINS, rpcTransport, type ChainKey } from './chain-config'
import { actoraPaymentStore } from './payments-bridge'
import { log } from './chain-data-reader'

const ERC20_TRANSFER_ABI = parseAbi([
  'event Transfer(address indexed from, address indexed to, uint256 value)',
])

/**
 * 校验「付款方 → payTo」的原生币直付并落幂等回执。
 * @returns 实付金额（wei）；不是有效直付时返回 null。
 */
export async function verifyNativePaymentTo(
  txHash: string,
  chain: ChainKey,
  payTo: string,
  minWei: bigint = 0n,
): Promise<bigint | null> {
  const target = CHAINS[chain]
  if (!target?.rpcUrl || !payTo) return null
  try {
    const client = createPublicClient({ transport: rpcTransport(chain) })
    const hash = txHash as `0x${string}`
    const [tx, receipt] = await Promise.all([
      client.getTransaction({ hash }).catch(() => null),
      client.getTransactionReceipt({ hash }).catch(() => null),
    ])
    if (!tx || !receipt || receipt.status !== 'success') return null
    if (!tx.to || tx.to.toLowerCase() !== payTo.toLowerCase()) return null
    if (tx.value < minWei) return null

    await actoraPaymentStore.credit({
      reference: txHash.toLowerCase(),
      payer: tx.from.toLowerCase(),
      amountWei: tx.value.toString(),
      asset: NATIVE_ASSET,
      chainId: target.chainId,
    })
    return tx.value
  } catch (err) {
    log.warn(`verifyNativePaymentTo failed (tx=${txHash}, chain=${String(chain)}): ${(err as Error).message}`)
    return null
  }
}

/**
 * 只读校验「付款方 → payTo」的 ERC-20 直付，**不落回执**。
 *
 * 以回执里的 `Transfer(token, from, to, value)` 为准（`log.address` 必须是
 * 代币合约，`to` 必须是约定的 payTo）。同一笔交易里可能有多条转账，只累加
 * 收款方为该 payTo 的部分，付款方取第一条命中的 `from`。
 *
 * 需要「先做幂等闸门、再入账」的调用方（对外 x402 按次调用）用本函数：回执
 * 唯一锚点应优先写审计表，避免校验通过但业务未执行时 tx 被提前占用。
 *
 * @returns `{ payer, amount }`；不是有效付款时返回 null。
 */
export async function readErc20PaymentTo(
  txHash: string,
  chain: ChainKey,
  token: string,
  payTo: string,
  minUnits: bigint = 0n,
): Promise<{ payer: string; amount: bigint } | null> {
  const target = CHAINS[chain]
  if (!target?.rpcUrl || !payTo || !token) return null
  try {
    const client = createPublicClient({ transport: rpcTransport(chain) })
    const receipt = await client
      .getTransactionReceipt({ hash: txHash as `0x${string}` })
      .catch(() => null)
    if (!receipt || receipt.status !== 'success') return null

    const transfers = parseEventLogs({
      abi: ERC20_TRANSFER_ABI,
      eventName: 'Transfer',
      logs: receipt.logs.filter((l) => l.address.toLowerCase() === token.toLowerCase()),
    })
    let total = 0n
    let payer: string | null = null
    for (const transfer of transfers) {
      if (String(transfer.args.to).toLowerCase() !== payTo.toLowerCase()) continue
      total += transfer.args.value
      payer ??= String(transfer.args.from).toLowerCase()
    }
    if (!payer || total < minUnits) return null
    return { payer, amount: total }
  } catch (err) {
    log.warn(`readErc20PaymentTo failed (tx=${txHash}, chain=${String(chain)}): ${(err as Error).message}`)
    return null
  }
}

/**
 * 校验「付款方 → payTo」的 ERC-20 直付（USDC 订阅 / 对外 x402 按次），并落
 * `x402_payments` 幂等回执。
 *
 * @returns 实付代币数量（最小单位）；不是有效付款时返回 null。
 */
export async function verifyErc20PaymentTo(
  txHash: string,
  chain: ChainKey,
  token: string,
  payTo: string,
  minUnits: bigint = 0n,
): Promise<bigint | null> {
  const paid = await readErc20PaymentTo(txHash, chain, token, payTo, minUnits)
  if (!paid) return null
  const target = CHAINS[chain]
  await actoraPaymentStore.credit({
    reference: txHash.toLowerCase(),
    payer: paid.payer,
    amountWei: paid.amount.toString(),
    asset: token,
    chainId: target.chainId,
  })
  return paid.amount
}
