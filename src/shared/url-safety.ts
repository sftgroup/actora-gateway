// ---------------------------------------------------------------------------
// Actora Gateway — 共享内核：URL 安全校验（G1，ownership.md §4）
// ---------------------------------------------------------------------------
// 纯函数，无 IO。原属 services/agent-listing-probe.ts，被 G2 上架路由与
// G5 Webhook 共用；下沉后避免「只 import 纯函数」的跨域边。
// 实现与注释原样搬迁（R3：只增不改语义）。
// ---------------------------------------------------------------------------

/** 私网 / 回环 / link-local 字面量 IP（主机名解析后的 IP 无法在此校验，见注释）。 */
const PRIVATE_HOST_PATTERNS: RegExp[] = [
  /^127\./,
  /^10\./,
  /^192\.168\./,
  /^172\.(1[6-9]|2\d|3[01])\./,
  /^169\.254\./,
  /^0\.0\.0\.0$/,
  /^\[?::1\]?$/,
  /^\[?::$/,
]

/**
 * 校验 endpoint 是否允许探活。返回错误信息，合法则返回 null。
 * - 只允许 https://；http:// 仅允许 hostname === 'localhost'（本地测试）；
 * - 拒绝 IP 字面量形式的私网 / 回环 / link-local 地址。
 */
export function checkEndpointSafety(endpoint: unknown): string | null {
  const raw = typeof endpoint === 'string' ? endpoint.trim() : ''
  if (!raw) return 'endpoint 不能为空'
  if (raw.length > 2048) return 'endpoint 过长'

  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return 'endpoint 不是合法 URL'
  }

  const host = url.hostname.toLowerCase()
  const isLocalhost = host === 'localhost'
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLocalhost)) {
    return 'endpoint 必须使用 https://（http://localhost 仅供本地测试）'
  }
  if (PRIVATE_HOST_PATTERNS.some((re) => re.test(host))) {
    return 'endpoint 不允许指向私网 / 回环地址'
  }
  return null
}
