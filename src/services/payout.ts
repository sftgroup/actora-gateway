// ---------------------------------------------------------------------------
// Actora Gateway — 历史法币结算（平台代收 → 链上代付）· 仅存量清理
// ---------------------------------------------------------------------------
// 2026-10-20：@0xinfrax/payments 0.3.0 移除 fiat（Stripe）rail —— 平台**不再持有
// 任何 Stripe 密钥、不再代收法币**，因此本模块不再产生新的 fiat_payouts 记录。
// 保留原因：清理历史已代收、尚未结清的 `fiat_payouts`（listCreatorEarnings 只读
// 查询 + settleCreator 存量出金）。
//
// 新增按次付费收款一律**直达开发者**：收款方 = `agents.payout_address`
// （迁移 062），平台不经手、不做二次出金。
//
// 资金安全边界（存量子系统沿用）：
//   - 默认关闭：PAYOUT_ENABLED !== true 或未配 PAYOUT_PRIVATE_KEY 时拒绝一切出金；
//   - 逐链价格必须显式配置（PAYOUT_USD_PRICE_BSC/ETHEREUM/BASE），未配置的链
//     **拒绝结算**（宁可不发，不可发错量），绝不回退占位价；
//   - 单批限额（payoutMinCents / payoutMaxCents）在签名前校验；
//   - 结算按 (creator, chain) 聚合：先原子认领（pending → processing）再发链上转账，
//     成功后落 fiat_settlements 并回写 fiat_payouts=paid。链上交易已成功但台账写库
//     失败时**绝不回退成 pending**（否则重试会重复付款），留 processing 待人工核对。
// ---------------------------------------------------------------------------

import { createPublicClient, createWalletClient, type Address, type Hex } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { config } from '../config'
import { getPool } from '../lib/db'
import { log } from './chain-data-reader'
import { CHAINS, rpcTransport } from './chain-config'
import { NATIVE_SYMBOL } from '../lib/aa-relay'

/** 允许出金的链（对外生产链；内部测试链/测试网原生币无价值，一律拒绝）。 */
export const PAYOUT_CHAINS = ['bsc', 'ethereum', 'base'] as const
export type PayoutChain = (typeof PAYOUT_CHAINS)[number]

export function isPayoutChain(v: unknown): v is PayoutChain {
  return typeof v === 'string' && (PAYOUT_CHAINS as readonly string[]).includes(v)
}

/** 出金总开关：手动开启（PAYOUT_ENABLED=true）且热钱包私钥就绪。 */
export function payoutAvailable(): boolean {
  return config.payoutEnabled && Boolean(config.payoutPrivateKey)
}

/** 该链原生币美元价（USD / 1 token）；0 = 未配置（拒绝结算）。 */
export function nativeUsdPrice(chain: string): number {
  switch (chain) {
    case 'bsc':
      return config.payoutNativeUsdPriceBsc
    case 'ethereum':
      return config.payoutNativeUsdPriceEthereum
    case 'base':
      return config.payoutNativeUsdPriceBase
    default:
      return 0
  }
}

/** 该链是否可出金（链在白名单 + 价格已配置）。 */
export function payoutChainReady(chain: string): boolean {
  return isPayoutChain(chain) && nativeUsdPrice(chain) > 0
}

/**
 * 美分 → 原生币 wei。整数运算（避免 Number 精度损失）：
 *   wei = cents × 1e16 / price
 * 价格以 1e6 定标转 BigInt 后整除（floor）。价格未配置 → 抛错。
 */
export function centsToWei(cents: number, chain: string): bigint {
  const price = nativeUsdPrice(chain)
  if (!price || price <= 0) {
    throw new Error(`PAYOUT_USD_PRICE for "${chain}" is not configured`)
  }
  if (!Number.isFinite(cents) || cents <= 0) {
    throw new Error(`invalid payout amount (cents=${cents})`)
  }
  const priceMicro = BigInt(Math.round(price * 1e6))
  return (BigInt(Math.round(cents)) * 10n ** 22n) / priceMicro
}

// ── 发布者收益视图 ──────────────────────────────────────────────────────────

export interface PendingGroup {
  chain: string
  count: number
  grossCents: number
  platformCutCents: number
  netCents: number
  /** 按链价折算的应付原生币（wei）；价格未配置 → null。 */
  netWei: string | null
  symbol: string
  payable: boolean
}

export interface CreatorEarnings {
  creator: string
  totals: {
    pendingNetCents: number
    settledNetCents: number
    pendingCount: number
    settledCount: number
  }
  pending: PendingGroup[]
  settlements: Array<{
    id: number
    chain: string
    amountWei: string
    amountCents: number
    currency: string
    payoutCount: number
    txHash: string
    note: string | null
    createdAt: string
  }>
}

/**
 * 发布者收益概览：未结（按链聚合）+ 已结批次。
 * creator 大小写不敏感（链上 creator 地址大小写不定）。
 */
export async function listCreatorEarnings(creator: string, settlementLimit = 100): Promise<CreatorEarnings> {
  const pool = getPool()
  const [pendingRes, settledRes, settlementsRes] = await Promise.all([
    pool.query(
      `SELECT COALESCE(fs.chain, '') AS chain,
              COUNT(*)::int AS count,
              COALESCE(SUM(p.amount_cents), 0)::bigint AS gross_cents,
              COALESCE(SUM(p.platform_cut_cents), 0)::bigint AS cut_cents
       FROM fiat_payouts p
       JOIN fiat_subscriptions fs ON fs.id = p.subscription_id
       WHERE lower(p.creator) = lower($1) AND p.status = 'pending'
       GROUP BY COALESCE(fs.chain, '')
       ORDER BY chain`,
      [creator]
    ),
    pool.query(
      `SELECT COUNT(*)::int AS count, COALESCE(SUM(amount_cents), 0)::bigint AS net_cents
       FROM fiat_settlements WHERE lower(creator) = lower($1)`,
      [creator]
    ),
    pool.query(
      `SELECT id, chain, amount_wei, amount_cents, currency, payout_count, tx_hash, note, created_at
       FROM fiat_settlements
       WHERE lower(creator) = lower($1)
       ORDER BY created_at DESC
       LIMIT $2`,
      [creator, settlementLimit]
    ),
  ])

  const pending: PendingGroup[] = pendingRes.rows.map((r: any) => {
    const grossCents = Number(r.gross_cents)
    const platformCutCents = Number(r.cut_cents)
    const netCents = grossCents - platformCutCents
    const chain = String(r.chain ?? '')
    const payable = payoutChainReady(chain)
    let netWei: string | null = null
    if (payable && netCents > 0) netWei = centsToWei(netCents, chain).toString()
    return {
      chain,
      count: Number(r.count),
      grossCents,
      platformCutCents,
      netCents,
      netWei,
      symbol: isPayoutChain(chain) ? NATIVE_SYMBOL[chain] : '',
      payable,
    }
  })

  return {
    creator,
    totals: {
      pendingNetCents: pending.reduce((a, g) => a + g.netCents, 0),
      settledNetCents: Number(settledRes.rows[0]?.net_cents ?? 0),
      pendingCount: pending.reduce((a, g) => a + g.count, 0),
      settledCount: Number(settledRes.rows[0]?.count ?? 0),
    },
    pending,
    settlements: settlementsRes.rows.map((r: any) => ({
      id: r.id,
      chain: r.chain,
      amountWei: r.amount_wei,
      amountCents: Number(r.amount_cents),
      currency: r.currency,
      payoutCount: Number(r.payout_count),
      txHash: r.tx_hash,
      note: r.note,
      createdAt: r.created_at,
    })),
  }
}

// ── 结算（链上出金） ────────────────────────────────────────────────────────

export interface SettleResult {
  creator: string
  chain: PayoutChain
  payoutCount: number
  netCents: number
  amountWei: string
  txHash: string
  settlementId: number
}

/** 用平台热钱包向 `to` 转原生币，等待回执确认成功。 */
async function sendNative(chain: PayoutChain, to: Address, value: bigint): Promise<Hex> {
  const info = CHAINS[chain]
  const chainObj = {
    id: info.chainId,
    name: chain,
    nativeCurrency: { name: NATIVE_SYMBOL[chain], symbol: NATIVE_SYMBOL[chain], decimals: 18 },
    rpcUrls: { default: { http: [info.rpcUrl] } },
  }
  const account = privateKeyToAccount(config.payoutPrivateKey as Hex)
  const wallet = createWalletClient({ chain: chainObj as any, transport: rpcTransport(chain) })
  const publicClient = createPublicClient({ chain: chainObj as any, transport: rpcTransport(chain) })
  const hash = await wallet.sendTransaction({ chain: chainObj as any, account, to, value })
  const receipt = await publicClient.waitForTransactionReceipt({ hash })
  if (receipt.status !== 'success') throw new Error(`payout tx reverted (${hash})`)
  return hash
}

/**
 * 结算某发布者在某条链上的全部待结收益：聚合为一次链上转账 + 一个结算批次。
 *
 * 幂等/并发安全：先 `UPDATE … status='processing'` 原子认领（并发第二次拿到 0 行），
 * 再发交易。交易失败 → 释放回 pending（未付款，可安全重试）。
 */
export async function settleCreator(creator: string, chain: string, note?: string): Promise<SettleResult> {
  if (!payoutAvailable()) {
    throw new Error('payout is disabled (set PAYOUT_ENABLED=true and PAYOUT_PRIVATE_KEY)')
  }
  if (!isPayoutChain(chain)) {
    throw new Error(`chain "${chain}" is not payout-eligible (use ${PAYOUT_CHAINS.join(' | ')})`)
  }
  if (nativeUsdPrice(chain) <= 0) {
    throw new Error(`PAYOUT_USD_PRICE_${chain.toUpperCase()} is not configured`)
  }
  if (!/^0x[0-9a-fA-F]{40}$/.test(creator)) {
    throw new Error('invalid creator address')
  }

  const pool = getPool()

  // 1) 原子认领：把 (creator, chain) 下所有 pending 标为 processing。
  const claim = await pool.query(
    `UPDATE fiat_payouts p SET status = 'processing'
     FROM fiat_subscriptions fs
     WHERE fs.id = p.subscription_id
       AND lower(p.creator) = lower($1)
       AND p.status = 'pending'
       AND fs.chain = $2
     RETURNING p.id, p.amount_cents, p.platform_cut_cents`,
    [creator, chain]
  )
  const rows = claim.rows
  if (rows.length === 0) throw new Error('no pending payouts for this creator/chain')

  const ids: number[] = rows.map((r: any) => r.id)
  const grossCents = rows.reduce((a: number, r: any) => a + Number(r.amount_cents), 0)
  const cutCents = rows.reduce((a: number, r: any) => a + Number(r.platform_cut_cents), 0)
  const netCents = grossCents - cutCents

  const release = async () => {
    try {
      await pool.query(
        `UPDATE fiat_payouts SET status = 'pending' WHERE id = ANY($1) AND status = 'processing'`,
        [ids]
      )
    } catch (e) {
      log.error(`[payout] release claim failed: ${(e as Error).message}`)
    }
  }

  // 2) 限额校验（未付款，可释放重来）。
  if (netCents < config.payoutMinCents) {
    await release()
    throw new Error(`net amount ${netCents}¢ is below the minimum ${config.payoutMinCents}¢`)
  }
  if (config.payoutMaxCents > 0 && netCents > config.payoutMaxCents) {
    await release()
    throw new Error(`net amount ${netCents}¢ exceeds the maximum ${config.payoutMaxCents}¢`)
  }

  const amountWei = centsToWei(netCents, chain)

  // 3) 链上转账（失败 → 释放认领，可安全重试）。
  let txHash: Hex
  try {
    txHash = await sendNative(chain, creator as Address, amountWei)
  } catch (err) {
    await release()
    throw err
  }

  // 4) 落批次 + 回写台账（同一事务）。
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const ins = await client.query(
      `INSERT INTO fiat_settlements (creator, chain, amount_wei, amount_cents, currency, payout_count, tx_hash, note)
       VALUES ($1, $2, $3, $4, 'usd', $5, $6, $7)
       RETURNING id`,
      [creator.toLowerCase(), chain, amountWei.toString(), netCents, ids.length, txHash, note ?? null]
    )
    const settlementId = ins.rows[0].id
    await client.query(
      `UPDATE fiat_payouts
       SET status = 'paid', payout_chain = $2, payout_amount_wei = $3,
           tx_hash = $4, settlement_id = $5, settled_at = NOW()
       WHERE id = ANY($1)`,
      [ids, chain, amountWei.toString(), txHash, settlementId]
    )
    await client.query('COMMIT')
    log.info(
      `[payout] settled creator=${creator} chain=${chain} count=${ids.length} ` +
      `net=${netCents}¢ wei=${amountWei} tx=${txHash}`
    )
    return { creator, chain, payoutCount: ids.length, netCents, amountWei: amountWei.toString(), txHash, settlementId }
  } catch (err) {
    await client.query('ROLLBACK')
    // 交易已上链：绝不回退成 pending（否则重试会重复付款），留 processing 待人工核对。
    log.error(
      `[payout] CRITICAL: tx ${txHash} succeeded but ledger write failed — ` +
      `payout ids [${ids.join(',')}] left 'processing' for manual reconcile: ${(err as Error).message}`
    )
    throw new Error(`on-chain payout ${txHash} succeeded but ledger write failed: ${(err as Error).message}`)
  } finally {
    client.release()
  }
}

export const payoutService = { payoutAvailable, nativeUsdPrice, payoutChainReady, centsToWei, listCreatorEarnings, settleCreator }
