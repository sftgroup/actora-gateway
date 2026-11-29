// ---------------------------------------------------------------------------
// Actora Gateway — Keel WaaS 内存假实现（联调 / 单测）
// ---------------------------------------------------------------------------
// Keel 的建址配额、流水字段、归集 gas 仍在确认（docs/KEEL_WAAS_REQUIREMENTS.md）。
// 在答复到位前，用本 Fake 跑通「建址 → 展示二维码 → 模拟入账 → 自动核销」整条
// 链路，前端与扫链 worker 不阻塞。
//
// 地址按 `reference:chain` 做确定性派生（sha256 前 40 hex），便于脚本复现；
// `simulateDeposit()` 直接推一笔流水，模拟用户扫码付款。
// ---------------------------------------------------------------------------

import { createHash } from 'node:crypto'
import type { SettlementChain } from '../lib/stablecoins'
import type { KeelWalletClient, KeelWalletTransaction } from './keel-wallet'

export interface FakeWallet {
  walletId: string
  chain: SettlementChain
  address: string
  reference: string
}

export interface FakeKeelWalletClient extends KeelWalletClient {
  /** 推一笔模拟入账（默认已确认 20 个块）。 */
  simulateDeposit(input: {
    to: string
    token: string
    amount: string
    chain?: SettlementChain
    from?: string
    confirmations?: number
    logIndex?: number
    txHash?: string
  }): KeelWalletTransaction
  /** 已建钱包（断言 / 调试用）。 */
  wallets(): FakeWallet[]
  /** 已发出转账（断言 / 调试用）。 */
  transfers(): Array<{ walletId: string; to: string; amount: string; chain: string; tokenAddress?: string; reference?: string; txHash: string }>
}

function digest(seed: string, bytes: number): string {
  return createHash('sha256').update(seed).digest('hex').slice(0, bytes * 2)
}

export function createFakeKeelWalletClient(): FakeKeelWalletClient {
  const byReference = new Map<string, FakeWallet>()
  const byWalletId = new Map<string, FakeWallet>()
  const deposits: KeelWalletTransaction[] = []
  const transfers: ReturnType<FakeKeelWalletClient['transfers']> = []
  const byTransferReference = new Map<string, { txHash: string; status: string }>()
  let nonce = 0

  return {
    async createWallet({ chain, reference }) {
      const key = `${reference}:${chain}`
      const existing = byReference.get(key)
      if (existing) return { walletId: existing.walletId, address: existing.address }

      // 同一 reference 换链 = 地址复用风险，Fake 按真实约束失败关闭。
      for (const wallet of byReference.values()) {
        if (wallet.reference === reference && wallet.chain !== chain) {
          throw new Error(`reference ${reference} is already bound to ${wallet.chain}`)
        }
      }

      const address = `0x${digest(`address:${key}`, 20)}`
      const wallet: FakeWallet = { walletId: `fake_w_${digest(key, 6)}`, chain, address, reference }
      byReference.set(key, wallet)
      byWalletId.set(wallet.walletId, wallet)
      return { walletId: wallet.walletId, address }
    },

    async address(chain) {
      const wallets = [...byWalletId.values()].filter((w) => w.chain === chain)
      const wallet = wallets[wallets.length - 1]
      if (!wallet) throw new Error(`no fake wallet on ${chain}`)
      return wallet.address
    },

    async transactions({ chain }) {
      return deposits.filter((d) => d.chain === chain)
    },

    async send({ walletId, to, amount, chain, tokenAddress, reference }) {
      if (!byWalletId.has(walletId)) throw new Error(`unknown wallet ${walletId}`)
      if (reference) {
        const cached = byTransferReference.get(reference)
        if (cached) return cached
      }
      nonce += 1
      const txHash = `0x${digest(`send:${walletId}:${to}:${amount}:${reference ?? nonce}`, 32)}`
      const result = { txHash, status: 'submitted' }
      transfers.push({ walletId, to, amount, chain, tokenAddress, reference, txHash })
      if (reference) byTransferReference.set(reference, result)
      return result
    },

    simulateDeposit(input) {
      nonce += 1
      const txHash = (input.txHash ?? `0x${digest(`deposit:${input.to}:${input.amount}:${nonce}`, 32)}`).toLowerCase()
      const deposit: KeelWalletTransaction = {
        chain: input.chain ?? 'bsc',
        txHash,
        logIndex: input.logIndex ?? 0,
        from: (input.from ?? `0x${digest(`payer:${nonce}`, 20)}`).toLowerCase(),
        to: input.to.toLowerCase(),
        token: input.token.toLowerCase(),
        amount: String(input.amount),
        confirmations: input.confirmations ?? 20,
        blockNumber: 1_000_000 + nonce,
      }
      deposits.push(deposit)
      return deposit
    },

    wallets() {
      return [...byWalletId.values()]
    },

    transfers() {
      return [...transfers]
    },
  }
}
