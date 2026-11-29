// ---------------------------------------------------------------------------
// Actora Gateway — Keel WaaS 建址 Provider 装配
// ---------------------------------------------------------------------------
// 把 `KeelWalletClient` 接到 `deposit-addresses.ts` 的 Provider 缝上，并给
// 扫链 / 归集 worker 共用同一个客户端实例（避免重复握手与配额浪费）。
//
// 未配置 `KEEL_WALLET_API_KEY` 时不注入：邮箱下单直接 503，订单保持 created，
// 不会产生「看似可用实际无法收款的地址」。
// ---------------------------------------------------------------------------

import { config } from '../config'
import { setDepositAddressProvider, type DepositAddressProvider } from './deposit-addresses'
import { createKeelWalletClient, type KeelWalletClient } from './keel-wallet'

let client: KeelWalletClient | null = null

/** 取共享客户端；未配置 Key 返回 null（调用方决定降级方式）。 */
export function getKeelWalletClient(): KeelWalletClient | null {
  if (!config.keelWalletApiKey) return null
  if (!client) client = createKeelWalletClient()
  return client
}

/** 启动期注入建址能力；返回 false 表示开关开但缺少凭证。 */
export function installDepositAddressProvider(): boolean {
  const wallet = getKeelWalletClient()
  if (!wallet) return false
  const provider: DepositAddressProvider = {
    createWallet: (params) => wallet.createWallet(params),
  }
  setDepositAddressProvider(provider)
  return true
}
