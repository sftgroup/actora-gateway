// ---------------------------------------------------------------------------
// Actora U3 — G5 trust 适配层
// ---------------------------------------------------------------------------
// x402 付费回执（rail='per_call'）由 G5 签发；U3 不直写 receipts。
// 失败语义与原实现一致：绝不阻断调用，内部吞错返回 null。
// ---------------------------------------------------------------------------

import * as receipts from '../../services/receipts'
import { remoteCallsEnabled } from './config'
import { postJson } from './http'

export type { Receipt, X402CallReceiptInput } from '../../services/receipts'

export const issueX402CallReceipt: typeof receipts.issueX402CallReceipt = async (input) => {
  if (!remoteCallsEnabled()) return receipts.issueX402CallReceipt(input)
  try {
    const out = await postJson<{ receipt?: receipts.Receipt | null }>('trustX402Receipt', input)
    return out.receipt ?? null
  } catch {
    return null
  }
}
