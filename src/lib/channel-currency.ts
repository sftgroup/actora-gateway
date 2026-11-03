// ---------------------------------------------------------------------------
// Actora Gateway — 渠道归因金额的币种口径
// ---------------------------------------------------------------------------
// 迁移 084 之前 `channel_attributions.amount_paid` 只存金额，原生币（18 位 wei）与
// ERC-20（如 USDC 6 位）混在同一列，SUM 后数量级失真。这里统一约定：
//   · token = null                  → 原生币（历史行同此口径）
//   · token = '0x…'（小写）         → ERC-20 合约地址
//   · decimals = null               → 未上报；原生币固定 18，ERC-20 展示时按最小单位
// 报表必须按 (token, decimals) 分组求和，不能跨币种相加。
// ---------------------------------------------------------------------------

export interface CurrencyKey {
  token: string | null
  decimals: number | null
}

/** 归因上报的币种归一：空 / 'native' / 零地址 → 原生币。非法地址抛错（路由转 400）。 */
export function normalizeCurrency(token?: unknown, decimals?: unknown): CurrencyKey {
  const raw = typeof token === 'string' ? token.trim() : ''
  const d = Number(decimals)
  const dec = Number.isInteger(d) && d >= 0 && d <= 36 ? d : null

  if (!raw || raw.toLowerCase() === 'native' || /^0x0{40}$/i.test(raw)) {
    return { token: null, decimals: dec ?? 18 }
  }
  if (!/^0x[0-9a-f]{40}$/i.test(raw)) {
    throw new Error('token must be an ERC-20 address, "native", or omitted')
  }
  return { token: raw.toLowerCase(), decimals: dec }
}

export interface CurrencyTotal {
  token: string | null
  decimals: number | null
  count: number
  amountPaid: string
  channelShare: string
}

interface AttributionRow {
  token?: string | null
  decimals?: number | null
  amount_paid?: string | null
}

/** 按 (token, decimals) 分组求和；原生币排在最前。 */
export function sumByCurrency(rows: AttributionRow[], shareBps: number): CurrencyTotal[] {
  const bps = BigInt(shareBps)
  const buckets = new Map<string, { token: string | null; decimals: number | null; count: number; amount: bigint; share: bigint }>()

  for (const r of rows) {
    const token = r.token ?? null
    const decimals = r.decimals ?? (token ? null : 18)
    const key = `${token ?? 'native'}:${decimals ?? '?'}`
    const bucket = buckets.get(key) ?? { token, decimals, count: 0, amount: 0n, share: 0n }
    const amount = r.amount_paid ? BigInt(r.amount_paid) : 0n
    bucket.count += 1
    bucket.amount += amount
    bucket.share += (amount * bps) / 10000n
    buckets.set(key, bucket)
  }

  return [...buckets.values()]
    .sort((a, b) => (a.token === null ? -1 : b.token === null ? 1 : 0))
    .map((b) => ({
      token: b.token,
      decimals: b.decimals,
      count: b.count,
      amountPaid: b.amount.toString(),
      channelShare: b.share.toString(),
    }))
}

/** 原生币桶（无记录时全 0），供旧字段 `totalShareWei` 等保持兼容。 */
export function nativeBucket(totals: CurrencyTotal[]): CurrencyTotal {
  return totals.find((t) => t.token === null) ?? {
    token: null, decimals: 18, count: 0, amountPaid: '0', channelShare: '0',
  }
}
