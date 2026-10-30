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
// 不支持 ERC-20 / escrow：这两条通道的收款方是平台合约与平台金库，属于
// 「平台代收」路径，不在本模块职责内。
// ---------------------------------------------------------------------------

import { createPublicClient } from 'viem'
import { NATIVE_ASSET } from '@keelcodes/payments'
import { CHAINS, rpcTransport, type ChainKey } from './chain-config'
import { actoraPaymentStore } from './payments-bridge'
import { log } from './chain-data-reader'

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
