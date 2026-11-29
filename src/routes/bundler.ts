// ---------------------------------------------------------------------------
// Actora Gateway — 标准 ERC-4337 Bundler RPC 代理（移动端智能账户）
// ---------------------------------------------------------------------------
// 移动端 APK **不能内置 `sk_wallet_*`** —— 打进包体即等于泄露。
// 故凭据由网关代持，客户端只访问本代理（Web 端已无 AA，仅移动端使用）：
//   POST /bundler            默认链（AA_RELAY_CHAIN，缺省 bsc）
//   POST /bundler/:chain     指定链（bsc / ethereum / base）
// 网关原样转发到 Keel：POST {AA_BUNDLER_URL}/v1/bundler/{chain}（Bearer 鉴权）。
//
// 只放行 Keel 公开的六个方法，避免把网关变成任意 RPC 通道；响应原样透传
// （JSON-RPC 2.0，HTTP 200 + error 对象；余额不足体现在
// `error.data.httpStatus === 402`，客户端不得重试）。
// ---------------------------------------------------------------------------
import { Router } from 'express'
import rateLimit from 'express-rate-limit'
import { config } from '../config'

/** 允许的 AA 结算链（与 x402 结算链一致）。 */
const AA_CHAINS = ['bsc', 'ethereum', 'base'] as const
type AaChain = (typeof AA_CHAINS)[number]
function isAaChain(chain: string): chain is AaChain {
  return (AA_CHAINS as readonly string[]).includes(chain)
}

/** Keel 标准 Bundler RPC 方法白名单 */
const ALLOWED_METHODS = new Set([
  'eth_chainId',
  'eth_supportedEntryPoints',
  'eth_estimateUserOperationGas',
  'eth_sendUserOperation',
  'eth_getUserOperationReceipt',
  'eth_getUserOperationByHash',
])

/** 单 IP 限流（全局 1000/min 之外的额外约束：广播是计费动作，成本更高） */
const bundlerLimiter = rateLimit({
  windowMs: 60_000,
  max: 120,
  standardHeaders: true,
  legacyHeaders: false,
  message: { jsonrpc: '2.0', id: null, error: { code: -32603, message: 'rate limit exceeded' } },
})

function defaultChain(): AaChain {
  return isAaChain(config.aaRelayChain) ? config.aaRelayChain : 'bsc'
}

function fail(res: any, code: number, message: string, status = 200) {
  return res.status(status).json({ jsonrpc: '2.0', id: null, error: { code, message } })
}

/** 校验单条 / 批量请求：JSON-RPC 2.0 + 方法白名单 */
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

router.post('/:chain?', bundlerLimiter, async (req, res) => {
  if (!config.aaBundlerApiKey) return fail(res, -32603, 'bundler proxy is not configured', 503)

  const chainParam = String(req.params.chain ?? '').trim().toLowerCase()
  if (chainParam && !isAaChain(chainParam)) {
    return fail(res, -32602, `unsupported chain: ${chainParam}`)
  }
  const chain: AaChain = chainParam ? (chainParam as AaChain) : defaultChain()

  const bad = invalidRequest(req.body)
  if (bad) return fail(res, bad.code, bad.message)

  const upstream = `${config.aaBundlerUrl.replace(/\/+$/, '')}/v1/bundler/${chain}`
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), 30_000)
  try {
    const r = await fetch(upstream, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${config.aaBundlerApiKey}`,
      },
      body: JSON.stringify(req.body),
      signal: ctrl.signal,
    })
    const text = await r.text()
    res.status(r.status).type('application/json').send(text)
  } catch (err: any) {
    // 上游不可达 / 超时：交给客户端退避（不重放，避免重复广播）
    fail(res, -32603, `bundler upstream unreachable: ${err?.message ?? String(err)}`, 502)
  } finally {
    clearTimeout(timer)
  }
})

export default router
