// ---------------------------------------------------------------------------
// Actora Gateway — 沙盒调用留痕（sandbox_test_runs）
// ---------------------------------------------------------------------------
// 两类写入共用，避免自测与试用链接各自拼 SQL：
//   · source='self'  → 开发者自测（计入上线预检的「成功 3 次」）；
//   · source='trial' → 外部试用链接调用（不计入预检，但进入 M5 调用流水）。
// 流水写入失败只告警：审计不能反过来阻断调用本身。
// ---------------------------------------------------------------------------

import { getPool } from '../lib/db'

export type SandboxRunMethod = 'tools/list' | 'tools/call'

/** 入参 / 出参落库上限：足够排查，又不会把大响应写进 DB。 */
const PAYLOAD_MAX_CHARS = 4000

/** 敏感键：值涉及 token / 密钥的一律脱敏后再落库。 */
const SENSITIVE_KEY =
  /(access[_-]?token|refresh[_-]?token|api[_-]?key|authorization|password|secret|private[_-]?key|session[_-]?key)/i

function redact(value: unknown, depth = 0): unknown {
  if (depth > 6) return '[truncated]'
  if (Array.isArray(value)) return value.slice(0, 50).map((item) => redact(item, depth + 1))
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      out[key] = SENSITIVE_KEY.test(key) ? '***' : redact(item, depth + 1)
    }
    return out
  }
  return value
}

/** 脱敏 + 截断；null / undefined 不落库（列保持 NULL）。 */
export function serializePayload(value: unknown): string | null {
  if (value === undefined || value === null) return null
  let text: string
  try {
    text = typeof value === 'string' ? value : (JSON.stringify(redact(value)) ?? String(value))
  } catch {
    text = String(value)
  }
  return text.length > PAYLOAD_MAX_CHARS
    ? `${text.slice(0, PAYLOAD_MAX_CHARS)}…(truncated ${text.length - PAYLOAD_MAX_CHARS} chars)`
    : text
}

export async function recordSandboxRun(input: {
  agentId: number
  owner: string
  method: SandboxRunMethod
  tool?: string
  ok: boolean
  latencyMs?: number
  errorCode?: string
  source?: 'self' | 'trial'
  /** tools/call 的实参；tools/list 无入参时为 undefined。 */
  request?: unknown
  /** 上游返回体（失败时可为 errorDetail）：序列化后截断。 */
  response?: unknown
}): Promise<void> {
  try {
    await getPool().query(
      `INSERT INTO sandbox_test_runs
         (agent_id, owner, method, tool, ok, latency_ms, error_code, source, request, response)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [
        input.agentId,
        input.owner,
        input.method,
        input.method === 'tools/call' ? (input.tool ?? null) : null,
        input.ok,
        input.latencyMs ?? null,
        input.errorCode ?? null,
        input.source ?? 'self',
        serializePayload(input.request),
        serializePayload(input.response),
      ]
    )
  } catch (err) {
    console.warn('[sandbox] failed to record run:', (err as Error).message)
  }
}
