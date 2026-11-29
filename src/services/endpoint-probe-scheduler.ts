// ---------------------------------------------------------------------------
// Actora Gateway — 端点探活调度器（迁移 069）
// ---------------------------------------------------------------------------
// 068 之后 agent_endpoints 是端点与探活的唯一事实源。本调度器负责让状态
// 不再依赖人工「重新探活」：
//   live   端点：probed_at 超过 30 分钟就重探；
//   failed 端点：retry_after 到期后重探，成功自动回 live 并清空冷却。
//
// 与上架接口同一口径：探活失败 → status='failed' + retry_after=+24h；
// 只有 a2a / mcp 能被探（openapi / x402 不探，始终保持原状态）。
//
// 只在主实例运行（isPrimaryInstance），每 5 分钟扫一轮，单轮最多 10 个端点、
// 并发 3 个；整轮失败只记日志，不抛出。
// ---------------------------------------------------------------------------

import { getPool } from '../lib/db'
import { isPrimaryInstance } from '../lib/instance'
import { log } from './chain-data-reader'
import { probeListing, type ProbeProtocol } from './agent-listing-probe'
import { recordAgentEndpointProbe } from './agent-spec'
import { webhooksPort } from '../shared/contracts'

/** live 端点的重探间隔。 */
export const PROBE_INTERVAL_MS = 30 * 60_000
const TICK_INTERVAL_MS = 5 * 60_000
const BATCH_SIZE = 10
const MAX_CONCURRENCY = 3
/** 与路由层一致的失败冷却。 */
const FAILURE_COOLDOWN_MS = 24 * 60 * 60 * 1000

const PROBE_KINDS: ProbeProtocol[] = ['a2a', 'mcp']

export interface ProbeCandidate {
  id: number
  chain: string
  agentId: number
  kind: ProbeProtocol
  url: string
  /** 探活前的状态 —— 只在状态发生变化时派发 webhook 事件。 */
  status: 'live' | 'failed'
}

export interface ProbeSweepResult {
  probed: number
  live: number
  failed: number
}

/** 到期待探的端点：live 已过期，或 failed 的冷却已到期。 */
export async function listProbeCandidates(limit = BATCH_SIZE): Promise<ProbeCandidate[]> {
  const { rows } = await getPool().query(
    `SELECT id, chain, agent_id, kind, url, status
       FROM agent_endpoints
      WHERE kind = ANY($3::text[])
        AND (
          (status = 'live' AND (probed_at IS NULL OR probed_at <= NOW() - ($1::int * INTERVAL '1 millisecond')))
          OR (status = 'failed' AND retry_after IS NOT NULL AND retry_after <= NOW())
        )
      ORDER BY probed_at NULLS FIRST
      LIMIT $2`,
    [PROBE_INTERVAL_MS, Math.max(1, Math.trunc(limit)), PROBE_KINDS],
  )

  return rows.map((row: any) => ({
    id: Number(row.id),
    chain: String(row.chain),
    agentId: Number(row.agent_id),
    kind: row.kind as ProbeProtocol,
    url: String(row.url),
    status: row.status === 'failed' ? 'failed' : 'live',
  }))
}

/** 状态迁移事件（070）：只在 live↔failed 翻转时派发，同态重探静默。 */
function notifyStateChange(
  candidate: ProbeCandidate,
  probe: { ok: boolean; latencyMs: number; attempts: number; error?: string },
): void {
  if (candidate.status === 'live' && !probe.ok) {
    void webhooksPort().dispatchEvent('endpoint.down', {
      chain: candidate.chain,
      agentId: candidate.agentId,
      endpointId: candidate.id,
      kind: candidate.kind,
      url: candidate.url,
      previousStatus: 'live',
      status: 'failed',
      probe,
      at: new Date().toISOString(),
    })
  } else if (candidate.status === 'failed' && probe.ok) {
    void webhooksPort().dispatchEvent('endpoint.recovered', {
      chain: candidate.chain,
      agentId: candidate.agentId,
      endpointId: candidate.id,
      kind: candidate.kind,
      url: candidate.url,
      previousStatus: 'failed',
      status: 'live',
      probe,
      at: new Date().toISOString(),
    })
  }
}

async function probeOne(candidate: ProbeCandidate): Promise<boolean> {
  let ok = false
  try {
    const probe = await probeListing(candidate.url, candidate.kind)
    ok = probe.ok
    await recordAgentEndpointProbe(candidate.id, {
      status: probe.ok ? 'live' : 'failed',
      probeResult: probe,
      retryAfter: probe.ok ? null : new Date(Date.now() + FAILURE_COOLDOWN_MS),
    })
    notifyStateChange(candidate, probe)
    if (!probe.ok) {
      log.warn(
        `endpoint probe failed (id=${candidate.id} ${candidate.kind} ${candidate.url}): ${probe.error ?? 'unknown'}`,
      )
    }
  } catch (err) {
    // 探活本身抛错（DNS / TLS 等）：同样按失败处理，避免每轮重复打同一个坏端点。
    log.warn(`endpoint probe error (id=${candidate.id}): ${(err as Error).message}`)
    const message = (err as Error).message
    await recordAgentEndpointProbe(candidate.id, {
      status: 'failed',
      probeResult: { ok: false, error: message },
      retryAfter: new Date(Date.now() + FAILURE_COOLDOWN_MS),
    })
    notifyStateChange(candidate, {
      ok: false,
      latencyMs: 0,
      attempts: 0,
      error: message,
    })
  }
  return ok
}

/** 跑一轮探活（最多 limit 个），返回本次结果分布。 */
export async function runProbeSweep(limit = BATCH_SIZE): Promise<ProbeSweepResult> {
  const candidates = await listProbeCandidates(limit)
  let live = 0
  let failed = 0

  for (let i = 0; i < candidates.length; i += MAX_CONCURRENCY) {
    const chunk = candidates.slice(i, i + MAX_CONCURRENCY)
    const results = await Promise.all(chunk.map((c) => probeOne(c)))
    for (const ok of results) {
      if (ok) live += 1
      else failed += 1
    }
  }

  return { probed: candidates.length, live, failed }
}

let sweepTimer: NodeJS.Timeout | null = null

export function startEndpointProbeScheduler(): void {
  if (sweepTimer) return
  if (!isPrimaryInstance()) return
  sweepTimer = setInterval(() => {
    runProbeSweep().catch((err) =>
      log.warn(`endpoint probe sweep failed: ${(err as Error).message}`),
    )
  }, TICK_INTERVAL_MS)
  sweepTimer.unref?.()
}

export function stopEndpointProbeScheduler(): void {
  if (sweepTimer) clearInterval(sweepTimer)
  sweepTimer = null
}
