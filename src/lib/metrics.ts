// ---------------------------------------------------------------------------
// Actora — 进程内最小指标（可观测性 P1，issue #87）
// ---------------------------------------------------------------------------
// 只做窗口内计数与单行汇总，不引入外部 APM / 指标库；输出与 pm2 stdout 同层。
// 汇总行字段保持稳定，便于 grep 与按窗口聚合：
//   [metrics] ts_utc=<ISO8601> pid=<pid> window_s=<n> requests_total=<n> status_4xx=<n>
//             status_5xx=<n> proxy_upstream_unavailable_total{u1}=<n> …{u2}=… {u3}=…
//             contract_version{unversioned}=<n> contract_version{<ver>}=<n> …
// · contract_version：按入站 X-Contract-Version 计数（缺失=unversioned；未知值净化
//   后计入，键数超上限归 other），服务 §5.G E-3 的 N-1 命中率对账。
// · pid：U0 以 cluster×2 运行时每个 worker 独立计数/输出，按 pid 区分窗口，
//   跨 worker 累计由外部按同一 ts 窗口相加得到。
// · 计数在每个窗口取走后清零；跨窗口累计值可由外部逐行相加得到。
// ---------------------------------------------------------------------------

/** 单元维度的固定输出集合（无流量补 0，保证指标名稳定）。 */
const UNIT_LABELS = ['u1', 'u2', 'u3'] as const

/** 契约版本计数：缺失请求头的标签，以及超出键数上限后的兜底标签。 */
const CONTRACT_VERSION_UNVERSIONED = 'unversioned'
const CONTRACT_VERSION_OTHER = 'other'
/** 键数上限，避免客户端伪造 header 造成日志/内存无界增长。 */
const MAX_CONTRACT_VERSION_KEYS = 12

/** 进程 pid（cluster 下区分各 worker 的窗口计数）。 */
const PROCESS_PID = process.pid

interface WindowState {
  startedAt: number
  requests: Record<string, number>
  status4xx: number
  status5xx: number
  upstreamUnavailable: Record<string, number>
  contractVersion: Record<string, number>
}

export interface MetricsWindow {
  windowSec: number
  requests: Record<string, number>
  status4xx: number
  status5xx: number
  upstreamUnavailable: Record<string, number>
  contractVersion: Record<string, number>
}

function emptyWindow(startedAt = Date.now()): WindowState {
  return {
    startedAt,
    requests: {},
    status4xx: 0,
    status5xx: 0,
    upstreamUnavailable: {},
    contractVersion: {},
  }
}

let window = emptyWindow()

/** 记录一次已完成请求（由 access log 中间件调用）。 */
export function noteRequest(unit: string, status: number): void {
  const key = unit || 'u0'
  window.requests[key] = (window.requests[key] ?? 0) + 1
  if (status >= 500) window.status5xx += 1
  else if (status >= 400) window.status4xx += 1
}

/** 记录一次代理 502（UPSTREAM_UNAVAILABLE），按被调单元归集。 */
export function noteProxyUpstreamUnavailable(unit: string): void {
  window.upstreamUnavailable[unit] = (window.upstreamUnavailable[unit] ?? 0) + 1
}

/**
 * 记录一次入站契约版本戳（`X-Contract-Version`）。
 * 缺失 → `unversioned`；未知值净化后计入，键数超上限兜底归 `other`。
 */
export function noteContractVersion(raw?: string | string[] | null): void {
  const first = Array.isArray(raw) ? raw[0] : raw
  const cleaned = String(first ?? '').trim().replace(/[^A-Za-z0-9._-]/g, '').slice(0, 40)
  let key = cleaned || CONTRACT_VERSION_UNVERSIONED
  if (
    key !== CONTRACT_VERSION_UNVERSIONED &&
    !(key in window.contractVersion) &&
    Object.keys(window.contractVersion).length >= MAX_CONTRACT_VERSION_KEYS
  ) {
    key = CONTRACT_VERSION_OTHER
  }
  window.contractVersion[key] = (window.contractVersion[key] ?? 0) + 1
}

/** 取出并清空当前窗口计数；下一次计数从 0 开始。 */
export function takeMetrics(now = Date.now()): MetricsWindow {
  const snapshot: MetricsWindow = {
    windowSec: Math.max(0, Math.round((now - window.startedAt) / 1000)),
    requests: window.requests,
    status4xx: window.status4xx,
    status5xx: window.status5xx,
    upstreamUnavailable: window.upstreamUnavailable,
    contractVersion: window.contractVersion,
  }
  window = emptyWindow(now)
  return snapshot
}

/** 重置窗口（测试用）。 */
export function resetMetrics(): void {
  window = emptyWindow()
}

/** 渲染一行 [metrics] 汇总。 */
export function formatMetricsLine(m: MetricsWindow, ts = new Date()): string {
  const requestsTotal = Object.values(m.requests).reduce((sum, n) => sum + n, 0)
  const units = UNIT_LABELS.map(
    (unit) => `proxy_upstream_unavailable_total{${unit}}=${m.upstreamUnavailable[unit] ?? 0}`,
  ).join(' ')
  // unversioned 恒定输出（无流量补 0），其余按标签排序，便于 grep 与逐窗口对账。
  const contract = [
    `contract_version{${CONTRACT_VERSION_UNVERSIONED}}=${m.contractVersion[CONTRACT_VERSION_UNVERSIONED] ?? 0}`,
    ...Object.keys(m.contractVersion)
      .filter((k) => k !== CONTRACT_VERSION_UNVERSIONED)
      .sort()
      .map((k) => `contract_version{${k}}=${m.contractVersion[k]}`),
  ].join(' ')
  return (
    `[metrics] ts_utc=${ts.toISOString()} pid=${PROCESS_PID} window_s=${m.windowSec} ` +
    `requests_total=${requestsTotal} status_4xx=${m.status4xx} status_5xx=${m.status5xx} ` +
    `${units} ${contract}`
  )
}

/** 启动周期汇总（intervalSec <= 0 关闭）；返回停止函数。 */
export function startMetricsReporter(intervalSec: number): () => void {
  if (!(intervalSec > 0)) return () => {}
  const timer = setInterval(() => {
    console.log(formatMetricsLine(takeMetrics()))
  }, intervalSec * 1000)
  timer.unref()
  return () => clearInterval(timer)
}
