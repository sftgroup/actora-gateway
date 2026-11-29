// ---------------------------------------------------------------------------
// Actora Gateway — 共享内核：金额换算（G1，ownership.md §4）
// ---------------------------------------------------------------------------
// 纯函数，无业务判断、无 IO。供 G4 的 x402 / 平台订单 / 入金清扫等调用，
// 不再从 G2 的 per-call-price 导入（消除「只 import 纯函数」的跨域边）。
// 实现与迁移前 services/per-call-price.ts 中的版本一字不差（R3：只增不改语义）。
// ---------------------------------------------------------------------------

/**
 * 美分 → 代币最小单位。USDC 的 $0.01 = 10^(decimals-2) 个最小单位
 * （6 位链为 1e4，BSC 的 18 位为 1e16）。
 */
export function usdCentsToTokenUnits(cents: number, decimals: number): bigint {
  if (!Number.isInteger(cents) || cents <= 0) return 0n
  if (!Number.isInteger(decimals) || decimals < 2 || decimals > 36) {
    throw new Error(`unsupported token decimals: ${decimals}`)
  }
  return BigInt(cents) * 10n ** BigInt(decimals - 2)
}
