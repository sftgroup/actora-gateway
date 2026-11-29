/** 每租户沙盒数量上限（不含已上线的）。 */
export const SANDBOX_AGENT_LIMIT = 3

/** 上线预检：至少需要的成功自测次数（tools/call）。 */
export const SANDBOX_MIN_SELF_TESTS = 3

/** 允许「上线」绑定的链：只有真实市场链才有正 ID 行。 */
export const PUBLISH_CHAINS = new Set(['bsc', 'ethereum', 'base'])

/** 只读自测的独立限速：30 次/分钟/钱包，不消耗租户 LLM 配额。
 *  与套餐 API 的 `rate_limit_rpm`（10/60/200）无关，固定值不随套餐变化（D4）。 */
export const SANDBOX_TEST_RPM = 30
export const TEST_WINDOW_MS = 60_000
/** 自测响应体上限：比探活的 256 KB 更小，只做回放。 */
export const MAX_TEST_RESPONSE_BYTES = 128 * 1024
export const TEST_METHODS = ['tools/list', 'tools/call'] as const
export type TestMethod = (typeof TEST_METHODS)[number]

export const testHits = new Map<string, number[]>()

/** 滑动窗口限速；返回 retryAfter（秒）。 */
export function testRateLimited(wallet: string): { limited: boolean; retryAfter: number } {
  const key = wallet.toLowerCase()
  const now = Date.now()
  const recent = (testHits.get(key) ?? []).filter((t) => now - t < TEST_WINDOW_MS)
  if (recent.length >= SANDBOX_TEST_RPM) {
    const retryAfter = Math.max(1, Math.ceil((TEST_WINDOW_MS - (now - recent[0])) / 1000))
    testHits.set(key, recent)
    return { limited: true, retryAfter }
  }
  recent.push(now)
  testHits.set(key, recent)
  return { limited: false, retryAfter: 0 }
}
