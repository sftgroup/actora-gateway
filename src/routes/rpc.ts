// ---------------------------------------------------------------------------
// Actora Gateway — 公开只读 JSON-RPC 代理（Web / 移动端）
// ---------------------------------------------------------------------------
// 浏览器与 App **不能内置 `sk_wallet_*`**（打进包体即泄露），故由网关代持凭据，
// 客户端统一访问：
//   POST /rpc/:chain      chain ∈ bsc | ethereum | base | sepolia
//
// 仅放行只读方法；`eth_sendRawTransaction` / `eth_sendTransaction` / `eth_sign*`
// 等写与签名方法一律拒绝（写操作走用户钱包或 `/bundler`）。
//
// 上游配额：Keel 的 ETH / Base 目前只有 publicnode 60 rpm 可用（Infura 槽位
// degraded），因此网关按链做额外限额，避免前端轮询把 indexer 的额度挤掉。
// 超限返回 JSON-RPC error（HTTP 200），客户端应退避。
// ---------------------------------------------------------------------------
import { Router } from 'express'
import rateLimit from 'express-rate-limit'
import { config } from '../config'
import { rpcHeadersFor, rpcUrlFor, type ChainKey } from '../services/chain-config'

/** 只读方法白名单 */
const ALLOWED_METHODS = new Set([
  'eth_chainId',
  'net_version',
  'web3_clientVersion',
  'eth_blockNumber',
  'eth_syncing',
  'eth_gasPrice',
  'eth_maxPriorityFeePerGas',
  'eth_feeHistory',
  'eth_getBalance',
  'eth_getCode',
  'eth_getStorageAt',
  'eth_getTransactionCount',
  'eth_call',
  'eth_estimateGas',
  'eth_createAccessList',
  'eth_getBlockByNumber',
  'eth_getBlockByHash',
  'eth_getBlockTransactionCountByNumber',
  'eth_getBlockTransactionCountByHash',
  'eth_getTransactionByHash',
  'eth_getTransactionByBlockNumberAndIndex',
  'eth_getTransactionReceipt',
  'eth_getBlockReceipts',
  'eth_getLogs',
])

const SUPPORTED_CHAINS = new Set<ChainKey>(['bsc', 'ethereum', 'base', 'sepolia'])

/** 单 IP 限流（浏览器一次页面渲染可能并发 10+ 个读请求） */
const ipLimiter = rateLimit({
  windowMs: 60_000,
  max: 180,
  standardHeaders: true,
  legacyHeaders: false,
  message: { jsonrpc: '2.0', id: null, error: { code: -32005, message: 'rate limit exceeded' } },
})

/** 上游按链配额（60s 滑动窗口）——防止前端流量挤占 indexer 的 Keel 额度 */
const chainBudget: Record<ChainKey, { used: number; resetAt: number }> = {
  bsc: { used: 0, resetAt: 0 },
  ethereum: { used: 0, resetAt: 0 },
  base: { used: 0, resetAt: 0 },
  sepolia: { used: 0, resetAt: 0 },
}

function chainCap(chain: ChainKey): number {
  switch (chain) {
    case 'bsc': return config.publicRpcLimitBsc
    case 'ethereum': return config.publicRpcLimitEthereum
    case 'base': return config.publicRpcLimitBase
    default: return config.publicRpcLimitSepolia
  }
}

function takeChainBudget(chain: ChainKey, n = 1): boolean {
  const now = Date.now()
  const b = chainBudget[chain]
  if (now >= b.resetAt) {
    b.used = 0
    b.resetAt = now + 60_000
  }
  if (b.used + n > chainCap(chain)) return false
  b.used += n
  return true
}

function fail(res: any, code: number, message: string, status = 200) {
  return res.status(status).json({ jsonrpc: '2.0', id: null, error: { code, message } })
}

/** 校验单条 / 批量请求：JSON-RPC 2.0 + 只读方法白名单 */
function invalidRequest(body: any): { code: number; message: string } | null {
  const items = Array.isArray(body) ? body : [body]
  if (Array.isArray(body) && body.length === 0) return { code: -32600, message: 'empty batch' }
  for (const item of items) {
    if (!item || typeof item !== 'object' || item.jsonrpc !== '2.0' || typeof item.method !== 'string') {
      return { code: -32600, message: 'invalid JSON-RPC request' }
    }
    if (!ALLOWED_METHODS.has(item.method)) {
      return { code: -32601, message: `method not allowed: ${item.method}` }
    }
  }
  return null
}

const router = Router()

router.post('/:chain', ipLimiter, async (req, res) => {
  const chainParam = String(req.params.chain ?? '').trim().toLowerCase() as ChainKey
  if (!SUPPORTED_CHAINS.has(chainParam)) {
    return fail(res, -32602, `unsupported chain: ${req.params.chain}`)
  }

  const bad = invalidRequest(req.body)
  if (bad) return fail(res, bad.code, bad.message)

  const count = Array.isArray(req.body) ? req.body.length : 1
  if (!takeChainBudget(chainParam, count)) {
    return fail(res, -32005, `rpc quota exceeded for ${chainParam}; retry later`)
  }

  const upstream = rpcUrlFor(chainParam)
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), 20_000)
  try {
    const r = await fetch(upstream, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...rpcHeadersFor(chainParam) },
      body: JSON.stringify(req.body),
      signal: ctrl.signal,
    })
    const text = await r.text()
    res.status(r.status).type('application/json').send(text)
  } catch (err: any) {
    fail(res, -32603, `rpc upstream unreachable: ${err?.message ?? String(err)}`, 502)
  } finally {
    clearTimeout(timer)
  }
})

export default router
