// ---------------------------------------------------------------------------
// Actora Gateway — Keel 收款地址（market listing）登记
// ---------------------------------------------------------------------------
// P4：开发者把自己的收款地址接进 Keel 托管结算。Keel 只允许把资金结算到
// 已登记 approved 的 payTo。登记有两条路径：
//
//   免签名（默认，2026-11-15 起）
//     POST {paymentsUrl}/market/listings  { payTo, network, asset, ...元数据 }
//     → { id, status }
//   带签名（仅在需要锁定槽位 / 接管他人占用时）
//     POST {paymentsUrl}/market/listings/challenge  → typedData
//     POST {paymentsUrl}/market/listings  { ...typedData.message, signature }
//   PATCH {paymentsUrl}/market/listings/{id}
//     { amount?, service?, name?, ... } → 更新后的条目（不需要挑战/签名）
//
// 签名由 payTo 私钥完成（证明地址所有权）；本服务不接触任何私钥，只用平台
// `sk_payment_*` 提交。生产环境 `review=auto`，提交即 approved。
//
// 关键契约（2026-11-12 与 Keel 对齐）：
//   · 目录元数据（service/description/endpoint/tags/...）必须放在 **challenge**
//     请求体里；只在 POST 时传会被丢弃。
//   · 签名字段严格等于 typedData.message（payTo/network/asset/amount/method/name/
//     nonce/issuedAt），service 等元数据不签名。
//   · amount 在签名域内 ⇒ 改价不能重登记（已签名条目 409），必须走 PATCH。
//   · 字段名是 `service`（不是 serviceName）。
//
// 约束：当前只开放 Base 主网 USDC（与 gate 的 eip3009 accept 一致）。
// ---------------------------------------------------------------------------

import { config } from '../config'
import { log } from './chain-data-reader'

/** Keel listing 只支持 Base USDC（gate 的 eip3009 轨）。 */
export const KEEL_LISTING_NETWORK = 'eip155:8453'
export const KEEL_LISTING_ASSET = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913'

const REQUEST_TIMEOUT_MS = 15_000
const EIP712_SIGNATURE_RE = /^0x[0-9a-fA-F]{130}$/

export interface ListingTypedData {
  domain: Record<string, unknown>
  types: Record<string, Array<{ name: string; type: string }>>
  primaryType: string
  message: Record<string, string>
}

export interface ListingChallenge {
  nonce: string
  expiresAt: string
  typedData: ListingTypedData
}

export interface KeelListing {
  id: string
  status: string
  payTo: string
  network: string
  asset: string
  /** 目录产品键；空串表示「只登记收款地址」的占槽条目。 */
  service?: string
  /** 目录展示价（USDC 最小单位）；'0' 时目录隐藏但仍可结算。 */
  amount?: string
  /** 仅 `/market/listings/mine` 返回：最后变更时间。 */
  updatedAt?: string
  /** 仅带 `since` 的增量结果中的墓碑记录。 */
  deletedAt?: string
}

/** 可随 challenge 一起提交、或通过 PATCH 更新的目录元数据。 */
export interface ListingMeta {
  amount?: string
  service?: string
  name?: string
  description?: string
  category?: string
  endpoint?: string
  httpMethod?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'HEAD'
  tags?: string[]
  docsUrl?: string
  sandboxUrl?: string
  decimals?: number
  gasBudgetWei?: string
  eip3009?: { name: string; version: string }
  freeQuota?: { calls: number; period: 'day' | 'month' }
}

/**
 * 平台统一的目录卡片元数据。`amount` 与实收价同源（见 getTenantListingAmountWei），
 * `endpoint` 指向 MCP 入口以便进入 Bazaar 发现面。
 */
export function defaultListingMeta(service: string, amount: string): ListingMeta {
  return {
    amount,
    service,
    name: 'Actora Agent Call',
    description: 'Pay-per-call access to Actora agents (x402, USDC on Base)',
    endpoint: `${config.oauthIssuer}/mcp`,
    httpMethod: 'POST',
    tags: ['ai-agent', 'mcp'],
    decimals: 6,
    eip3009: { name: 'USD Coin', version: '2' },
  }
}

/** Keel 返回的业务错误（`{code, message}`），供路由映射状态码。 */
export class KeelListingError extends Error {
  constructor(
    public readonly code: string,
    public readonly status: number,
    message: string,
  ) {
    super(message)
    this.name = 'KeelListingError'
  }
}

function endpoint(path: string): string {
  return `${config.keelX402PaymentsUrl.replace(/\/+$/, '')}${path}`
}

async function callKeel(
  method: 'POST' | 'PATCH' | 'GET' | 'DELETE',
  path: string,
  body?: unknown,
): Promise<Record<string, unknown>> {
  if (!config.keelX402PaymentsKey) {
    throw new KeelListingError('KEEL_NOT_CONFIGURED', 503, 'KEEL_X402_PAYMENTS_KEY 未配置')
  }
  let res: Response
  try {
    res = await fetch(endpoint(path), {
      method,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${config.keelX402PaymentsKey}`,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })
  } catch (err) {
    log.warn(`keel listings: ${method} ${path} 请求失败: ${(err as Error).message}`)
    throw new KeelListingError('KEEL_UNAVAILABLE', 502, 'Keel 暂时不可用，请稍后重试')
  }

  const payload = (await res.json().catch(() => ({}))) as Record<string, unknown>
  if (!res.ok) {
    const code = typeof payload.code === 'string' ? payload.code : `HTTP_${res.status}`
    const message = typeof payload.message === 'string' ? payload.message : `Keel 返回 ${res.status}`
    log.warn(`keel listings: ${method} ${path} ${res.status} ${code}: ${message}`)
    throw new KeelListingError(code, res.status, message)
  }
  return payload
}

function toListing(
  payload: Record<string, unknown>,
  fallback: { payTo: string; network?: string; asset?: string },
): KeelListing {
  const id = typeof payload.id === 'string' ? payload.id : ''
  if (!id) {
    throw new KeelListingError('INVALID_LISTING', 502, 'Keel 未返回 listing id')
  }
  return {
    id,
    status: typeof payload.status === 'string' ? payload.status : 'pending',
    payTo: typeof payload.payTo === 'string' ? payload.payTo : fallback.payTo,
    network: typeof payload.network === 'string' ? payload.network : (fallback.network ?? KEEL_LISTING_NETWORK),
    asset: typeof payload.asset === 'string' ? payload.asset : (fallback.asset ?? KEEL_LISTING_ASSET),
    ...(typeof payload.service === 'string' ? { service: payload.service } : {}),
    ...(typeof payload.amount === 'string' ? { amount: payload.amount } : {}),
    ...(typeof payload.updatedAt === 'string' ? { updatedAt: payload.updatedAt } : {}),
    ...(typeof payload.deletedAt === 'string' ? { deletedAt: payload.deletedAt } : {}),
  }
}

/**
 * 取一条 EIP-712 所有权挑战（10 分钟有效）。
 * 目录元数据（service/description/endpoint/tags/...）必须随挑战一起提交，
 * Keel 会把 challenge 的请求体作为登记输入；只在登记 POST 时传会被丢弃。
 */
export async function createListingChallenge(
  payTo: string,
  meta: ListingMeta = {},
): Promise<ListingChallenge> {
  const payload = await callKeel('POST', '/market/listings/challenge', {
    payTo,
    network: KEEL_LISTING_NETWORK,
    asset: KEEL_LISTING_ASSET,
    ...meta,
  })
  const typedData = payload.typedData as ListingTypedData | undefined
  const nonce = typeof payload.nonce === 'string' ? payload.nonce : typedData?.message?.nonce
  if (!typedData || !typedData.message || !nonce) {
    throw new KeelListingError('INVALID_CHALLENGE', 502, 'Keel 挑战响应缺少 typedData')
  }
  return {
    nonce,
    expiresAt: typeof payload.expiresAt === 'string' ? payload.expiresAt : '',
    typedData,
  }
}

/**
 * 提交签名登记。请求体必须与挑战消息逐字段一致（Keel 会比对），
 * 因此这里直接回放 `typedData.message`，只额外附加签名。
 * 目录元数据不在请求体里回放——它在 challenge 阶段已被 Keel 记录。
 *
 * 仅在需要锁定槽位（防他人免签名抢占）时才使用；常规登记走
 * {@link registerListingUnsigned}，不需要钱包签名。
 */
export async function registerListing(input: {
  payTo: string
  signature: string
  typedData: ListingTypedData
}): Promise<KeelListing> {
  const { payTo, signature, typedData } = input
  if (!EIP712_SIGNATURE_RE.test(signature)) {
    throw new KeelListingError('INVALID_SIGNATURE', 400, 'signature must be a 65-byte hex string')
  }
  const message = typedData?.message ?? {}
  if (String(message.payTo ?? '').toLowerCase() !== payTo.toLowerCase()) {
    throw new KeelListingError('CHALLENGE_MISMATCH', 400, '挑战消息的 payTo 与提交地址不一致')
  }
  if (message.network !== KEEL_LISTING_NETWORK || String(message.asset ?? '').toLowerCase() !== KEEL_LISTING_ASSET) {
    throw new KeelListingError('CHALLENGE_MISMATCH', 400, '挑战消息的 network/asset 不受支持')
  }
  if (!message.nonce || !message.issuedAt) {
    throw new KeelListingError('CHALLENGE_MISMATCH', 400, '挑战消息缺少 nonce/issuedAt')
  }

  const payload = await callKeel('POST', '/market/listings', { ...message, signature })
  return toListing(payload, { payTo })
}

/**
 * 免签名登记（默认路径）：直接 `POST /market/listings`，不需要挑战与签名。
 * Keel 允许 EVM 地址免签名直登，生产 `review=auto` 返回 `status=approved`。
 * 代价是不锁定槽位：若该 `(network, asset, payTo)` 已被他人登记，会 409
 * ALREADY_LISTED，此时只能改用 {@link registerListing} 带签名接管。
 */
export async function registerListingUnsigned(input: {
  payTo: string
  meta?: ListingMeta
}): Promise<KeelListing> {
  const { payTo, meta = {} } = input
  const payload = await callKeel('POST', '/market/listings', {
    payTo,
    network: KEEL_LISTING_NETWORK,
    asset: KEEL_LISTING_ASSET,
    ...meta,
  })
  return toListing(payload, { payTo })
}

/**
 * 自助更新目录条目（不需要挑战/签名）。改价必须走这里：
 * amount 在签名域内，已签名条目重复 POST 会 409。
 */
export async function updateListing(id: string, patch: ListingMeta): Promise<KeelListing> {
  const listingId = String(id ?? '').trim()
  if (!/^[0-9a-f]{16,64}$/i.test(listingId)) {
    throw new KeelListingError('INVALID_LISTING_ID', 400, 'listing id 格式不正确')
  }
  const payload = await callKeel('PATCH', `/market/listings/${listingId}`, patch)
  return toListing(payload, { payTo: typeof payload.payTo === 'string' ? payload.payTo : '' })
}

/**
 * 彻底下架（204，硬删除）：立即释放产品槽；若这是该 payTo 的最后一条，
 * 该地址同时退出结算白名单。只想从目录隐藏时请改用 `updateListing(id, { amount: '0' })`。
 */
export async function deleteListing(id: string): Promise<void> {
  const listingId = String(id ?? '').trim()
  if (!/^[0-9a-f]{16,64}$/i.test(listingId)) {
    throw new KeelListingError('INVALID_LISTING_ID', 400, 'listing id 格式不正确')
  }
  await callKeel('DELETE', `/market/listings/${listingId}`)
}

/**
 * 平台账号名下的全部条目（含 pending/rejected），用于重复登记时接管已有 listing。
 * Keel 的公开目录只返回 approved && amount!=0，看不到自己隐藏的条目。
 */
export async function listMyListings(): Promise<KeelListing[]> {
  const payload = await callKeel('GET', '/market/listings/mine')
  const raw = Array.isArray(payload.listings)
    ? payload.listings
    : Array.isArray(payload)
      ? payload
      : []
  return raw
    .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object' && Boolean((item as Record<string, unknown>).id))
    .map((item) => toListing(item, { payTo: String(item.payTo ?? '') }))
}

/**
 * 增量拉取：只返回 `since` 之后有过变更的条目；带 `since` 时 Keel 会合并墓碑
 * （`status='deleted'` + `deletedAt`），不带 `since` 时只返回现存条目。
 * `maxCursor` 为本批最大的 `updatedAt/deletedAt`，用于推进游标。
 */
export async function listMyListingsSince(
  since: string,
  opts: { limit?: number; offset?: number } = {},
): Promise<{ listings: KeelListing[]; total: number; maxCursor: string | null }> {
  const params = new URLSearchParams({ since })
  if (opts.limit) params.set('limit', String(opts.limit))
  if (opts.offset) params.set('offset', String(opts.offset))
  const payload = await callKeel('GET', `/market/listings/mine?${params.toString()}`)
  const raw = Array.isArray(payload.listings) ? payload.listings : []
  const listings = raw
    .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object' && Boolean((item as Record<string, unknown>).id))
    .map((item) => toListing(item, { payTo: String(item.payTo ?? '') }))

  let maxCursor: string | null = null
  for (const l of listings) {
    const ts = l.deletedAt ?? l.updatedAt
    if (ts && (!maxCursor || ts > maxCursor)) maxCursor = ts
  }
  return {
    listings,
    total: typeof payload.total === 'number' ? payload.total : listings.length,
    maxCursor,
  }
}

/**
 * 在平台名下找「同一 payTo」的 approved 条目：优先 service 精确匹配，
 * 其次空 service（P5 之前的纯收款地址条目）。找不到返回 null。
 */
export async function findMyListing(payTo: string, service?: string): Promise<KeelListing | null> {
  const listings = await listMyListings()
  const target = payTo.toLowerCase()
  const candidates = listings.filter(
    (l) => l.payTo.toLowerCase() === target && l.status === 'approved',
  )
  const exact = service ? candidates.find((l) => (l.service ?? '') === service) : undefined
  return exact ?? candidates.find((l) => !l.service) ?? null
}
