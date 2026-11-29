// ---------------------------------------------------------------------------
// Actora Gateway — Keel WaaS 钱包客户端（建址 / 查址 / 流水 / 归集）
// ---------------------------------------------------------------------------
// 把 `@keelcodes/sdk` 收口成 4 个我方需要的动作，供：
//   · `deposit-addresses.ts` 建订单专属地址；
//   · 扫链 worker 拉流水（D5）；
//   · 归集 worker 转出（D7）。
//
// Keel 的 `transactions()` 返回结构尚未冻结（docs/KEEL_WAAS_REQUIREMENTS.md
// G8 待答），这里做一层宽容归一化：只保留能确定「谁付给谁、多少、几确认」的
// 字段，缺字段的条目直接丢弃，避免扫链把脏数据当入账。
// ---------------------------------------------------------------------------

import Keel from '@keelcodes/sdk'
import { config } from '../config'
import type { SettlementChain } from '../lib/stablecoins'

/** 一笔可匹配的链上转账（入账 / 出账方向由调用方按 `to` 判定）。 */
export interface KeelWalletTransaction {
  chain: string
  txHash: string
  logIndex: number
  from: string
  to: string
  /** ERC-20 合约地址（小写）；原生币为 `NATIVE`。 */
  token: string
  /** 原子单位（十进制字符串）。 */
  amount: string
  confirmations: number
  blockNumber: number | null
}

/** 我方依赖的 Keel 钱包能力；Fake 与真实实现共用此契约。 */
export interface KeelWalletClient {
  createWallet(params: {
    chain: SettlementChain
    reference: string
  }): Promise<{ walletId: string; address: string }>
  /** 查询当前凭证作用域的钱包在该链的地址（诊断 / 补偿用）。 */
  address(chain: SettlementChain): Promise<string>
  transactions(params: { chain: SettlementChain; limit?: number }): Promise<KeelWalletTransaction[]>
  send(params: {
    walletId: string
    to: string
    amount: string
    chain: SettlementChain
    tokenAddress?: string
    reference?: string
  }): Promise<{ txHash: string; status: string }>
}

export interface KeelWalletClientOptions {
  apiKey?: string
  baseUrl?: string
  rpcBaseUrl?: string
}

/** 真实实现：薄封装 SDK，未配置 API Key 时构造即失败（启动期暴露）。 */
export function createKeelWalletClient(opts: KeelWalletClientOptions = {}): KeelWalletClient {
  const apiKey = opts.apiKey ?? config.keelWalletApiKey
  if (!apiKey) throw new Error('KEEL_WALLET_API_KEY is not configured')

  const keel = new Keel({
    apiKey,
    baseUrl: opts.baseUrl ?? config.keelBaseUrl,
    rpcBaseUrl: opts.rpcBaseUrl ?? config.keelRpcBaseUrl,
  })

  return {
    async createWallet({ chain, reference }) {
      const created = await keel.wallet.create({ type: 'waas', chain, reference })
      const address = String(created.address ?? '').toLowerCase()
      const walletId = String(created.walletId ?? '')
      if (!walletId || !address) throw new Error('keel wallet.create returned no walletId/address')
      return { walletId, address }
    },

    async address(chain) {
      const res = await keel.wallet.address(chain)
      const address = pickString(res, ['address', 'walletAddress', 'wallet_address'])
      if (!address) throw new Error('keel wallet.address returned no address')
      return address.toLowerCase()
    },

    async transactions({ chain, limit }) {
      const res = await keel.wallet.transactions({ chain, nc: true, ...(limit ? { limit } : {}) })
      return normalizeKeelTransactions(res, chain)
    },

    async send({ walletId, to, amount, chain, tokenAddress, reference }) {
      const res = await keel.wallet.send({
        walletId,
        to,
        amount,
        chain,
        ...(tokenAddress ? { tokenAddress } : {}),
        ...(reference ? { reference } : {}),
      })
      const txHash = String(res.txHash ?? '')
      if (!txHash) throw new Error('keel wallet.send returned no txHash')
      return { txHash, status: String(res.status ?? '') }
    },
  }
}

const LIST_KEYS = ['transactions', 'list', 'items', 'records', 'data'] as const

/** 从多种响应包裹中取出交易数组。 */
function extractList(res: unknown): unknown[] {
  if (Array.isArray(res)) return res
  if (!res || typeof res !== 'object') return []
  const obj = res as Record<string, unknown>
  for (const key of LIST_KEYS) {
    const value = obj[key]
    if (Array.isArray(value)) return value
    if (value && typeof value === 'object') {
      const inner = extractList(value)
      if (inner.length) return inner
    }
  }
  return []
}

function pick(raw: Record<string, unknown>, keys: string[]): unknown {
  for (const key of keys) {
    if (raw[key] !== undefined && raw[key] !== null && raw[key] !== '') return raw[key]
  }
  return undefined
}

/** 取字符串；顶层缺失时下钻一层 `data`（Keel 部分端点返回统一信封）。 */
function pickString(raw: Record<string, unknown>, keys: string[]): string {
  const value = pick(raw, keys)
  if (value !== undefined) return String(value)
  const data = raw.data
  if (data && typeof data === 'object' && !Array.isArray(data)) {
    return pickString(data as Record<string, unknown>, keys)
  }
  return ''
}

/** 归一化 Keel 流水；字段不全或缺少 txHash / to 的条目直接丢弃。 */
export function normalizeKeelTransactions(res: unknown, chain: string): KeelWalletTransaction[] {
  const out: KeelWalletTransaction[] = []
  for (const item of extractList(res)) {
    if (!item || typeof item !== 'object') continue
    const raw = item as Record<string, unknown>
    const txHash = pickString(raw, ['txHash', 'tx_hash', 'hash']).toLowerCase()
    const to = pickString(raw, ['to', 'toAddress', 'to_address']).toLowerCase()
    if (!/^0x[0-9a-f]{64}$/.test(txHash) || !/^0x[0-9a-f]{40}$/.test(to)) continue

    const token = pickString(raw, ['token', 'tokenAddress', 'token_address', 'contract']).toLowerCase()
    const amount = pickString(raw, ['amount', 'value', 'units'])
    if (!amount) continue

    const logIndex = Number(pick(raw, ['logIndex', 'log_index']) ?? 0)
    const confirmations = Number(pick(raw, ['confirmations', 'confirmationsCount']) ?? 0)
    const blockNumber = Number(pick(raw, ['blockNumber', 'block_number']) ?? NaN)

    out.push({
      chain: pickString(raw, ['chain']) || chain,
      txHash,
      logIndex: Number.isFinite(logIndex) ? logIndex : 0,
      from: pickString(raw, ['from', 'fromAddress', 'from_address']).toLowerCase(),
      to,
      token: /^0x[0-9a-f]{40}$/.test(token) ? token : 'NATIVE',
      amount: String(amount),
      confirmations: Number.isFinite(confirmations) ? confirmations : 0,
      blockNumber: Number.isFinite(blockNumber) ? blockNumber : null,
    })
  }
  return out
}
