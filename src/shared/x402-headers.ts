// 下沉到 shared（P3-2a）：从 x402 请求头解析付款凭据的纯函数，
// 仅依赖 @keelcodes/payments#decodeHeader，零 DB、零领域状态，
// 供 G8（mcp-executor / 客户端挑战）与 G4（agent-x402 直付）共享。
// 原 services/agent-x402.ts 仅 re-export 本文件的 paymentTxFromHeaders。

import { decodeHeader } from '@keelcodes/payments'

/**
 * 从请求头解析一次性付款凭据（只有登记过的 txHash 才能换取调用）：
 *   · `PAYMENT-SIGNATURE`（x402 v2）→ `payload.payload.txHash`
 *   · `X-PAYMENT`（v1 兼容）→ txHash
 *
 * 平台不代提交、不托管，因此 v2 的 `PAYMENT-SIGNATURE` 只认其中**已上链**的
 * funding tx；需要 facilitator 广播的纯签名凭据一律当作未付款。
 */
export function paymentTxFromHeaders(headers: Record<string, unknown>): string | null {
  const signature = String(headers['payment-signature'] ?? '').trim()
  if (signature) {
    try {
      const payload = decodeHeader<{ payload?: { txHash?: string } }>(signature)
      const tx = String(payload?.payload?.txHash ?? '').trim()
      if (tx) return tx
    } catch {
      // 非法 header 按「未付款」处理，由调用方回 402 挑战。
    }
  }
  const legacy = String(headers['x-payment'] ?? '').trim()
  return legacy || null
}
