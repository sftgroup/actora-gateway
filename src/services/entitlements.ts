// ---------------------------------------------------------------------------
// Actora Gateway — 平台侧调用权（entitlements）
// ---------------------------------------------------------------------------
// 只存平台自己发放的调用权（中心化套餐 / 按次凭证 / 免费额度 / 运营手动）。
// **不镜像链上订阅**：链上订阅由 agent-access 实时读 SubscriptionManager，
// 避免表与链状态双写不一致（详见迁移 061 的说明）。
//
// 判权入口：agent-access.hasAccess 第一步查本表，命中即放行；未命中再回落
// 「owner / 链上订阅」判定。因此这里只是一个**增量**来源，不改变既有语义。
// ---------------------------------------------------------------------------

import { getPool } from '../lib/db'
import { log } from './chain-data-reader'
import type { EntitlementPort } from '../shared/contracts'

/** 调用权来源：必须与迁移 061 的 CHECK 约束一致。 */
export type EntitlementSource = 'central_plan' | 'x402_per_call' | 'free_quota' | 'manual'

export interface GrantEntitlementInput {
  /** 缺省 'central'（中心化 agent）。 */
  chain?: string
  agentId: number
  /** 调用方主体（小写钱包地址，或平台内部 id）。 */
  subject: string
  source: EntitlementSource
  /** 来源凭证（订阅 id / 支付 reference / 批次号）；缺省空串。 */
  reference?: string
  /** 到期时间；不传 = 永久有效（仍需手动撤销）。 */
  expiresAt?: Date | null
  /** 次数上限；不传 / null = 不限次（仅受 expiresAt 约束）。 */
  quota?: number | null
  metadata?: Record<string, unknown>
}

export interface EntitlementRow {
  id: string
  chain: string
  agent_id: number
  subject: string
  source: EntitlementSource
  reference: string
  expires_at: Date | null
  revoked_at: Date | null
  /** NULL = 不限次。 */
  quota: number | null
  used: number
  metadata: Record<string, unknown>
  created_at: Date
  updated_at: Date
}

// ── 判权短缓存（与 agent-access 的 30s TTL 同口径） ────────────────────────
const CACHE_TTL_MS = 30_000
const activeCache = new Map<string, { ok: boolean; ts: number }>()

function cacheKey(chain: string, agentId: number, subject: string): string {
  return `${chain}:${agentId}:${subject}`
}

/** 发放 / 撤销后调用，确保下一次请求立刻看到新状态。 */
export function clearEntitlementCache(agentId?: number, subject?: string): void {
  if (agentId === undefined) {
    activeCache.clear()
    return
  }
  const sub = subject?.toLowerCase()
  for (const key of activeCache.keys()) {
    const [, id, s] = key.split(':')
    if (Number(id) !== agentId) continue
    if (sub && s !== sub) continue
    activeCache.delete(key)
  }
}

/**
 * 该主体对某 agent 是否有**平台发放**的有效调用权。
 * 判定口径：未撤销 且（无到期时间或未到期）且（不限次或未用尽）。
 */
export async function hasActiveEntitlement(
  subject: string,
  agentId: number,
  chain = 'central',
): Promise<boolean> {
  const sub = (subject || '').toLowerCase()
  if (!sub || sub === 'unknown') return false

  const key = cacheKey(chain, agentId, sub)
  const hit = activeCache.get(key)
  if (hit && Date.now() - hit.ts < CACHE_TTL_MS) return hit.ok

  let ok = false
  try {
    const { rows } = await getPool().query(
      `SELECT 1 FROM entitlements
        WHERE chain = $1 AND agent_id = $2 AND subject = $3
          AND revoked_at IS NULL
          AND (expires_at IS NULL OR expires_at > NOW())
          AND (quota IS NULL OR used < quota)
        LIMIT 1`,
      [chain, agentId, sub],
    )
    ok = rows.length > 0
  } catch (err) {
    // 表未迁移 / 查询失败时按「无授权」处理：调用方仍会走 owner / 链上订阅判定。
    log.warn(`hasActiveEntitlement failed (agent=${agentId} chain=${chain}): ${(err as Error).message}`)
  }

  activeCache.set(key, { ok, ts: Date.now() })
  return ok
}

/**
 * 发放调用权（幂等）：同一 (chain, agent_id, subject, source, reference) 重复
 * 发放只刷新有效期 / 配额 / 元数据，并把「已撤销」的行重新激活。
 * 注意：重复发放**不重置** `used`（补量请调大 quota 或换 reference 发新的一条）。
 */
export async function grantEntitlement(input: GrantEntitlementInput): Promise<void> {
  const chain = input.chain ?? 'central'
  const subject = input.subject.toLowerCase()
  const reference = input.reference ?? ''
  const quota = input.quota ?? null
  await getPool().query(
    `INSERT INTO entitlements (chain, agent_id, subject, source, reference, expires_at, quota, metadata)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     ON CONFLICT (chain, agent_id, subject, source, reference) DO UPDATE
       SET expires_at = EXCLUDED.expires_at,
           quota      = EXCLUDED.quota,
           revoked_at = NULL,
           metadata   = EXCLUDED.metadata,
           updated_at = NOW()`,
    [chain, input.agentId, subject, input.source, reference, input.expiresAt ?? null, quota, JSON.stringify(input.metadata ?? {})],
  )
  clearEntitlementCache(input.agentId, subject)
  log.info(`entitlement granted: chain=${chain} agent=${input.agentId} subject=${subject} source=${input.source} quota=${quota ?? '∞'}`)
}

/**
 * 免费额度**只发一次**（自动发放用）：同一 (chain, agent, subject, source='free_quota',
 * reference) 已存在时不做任何修改（与 `grantEntitlement` 的 upsert 区分）。
 * @returns true = 本次真的新发了额度。
 */
export async function grantFreeQuotaOnce(input: {
  chain?: string
  agentId: number
  subject: string
  quota: number
  reference: string
  expiresAt?: Date | null
  metadata?: Record<string, unknown>
}): Promise<boolean> {
  const chain = input.chain ?? 'central'
  const subject = input.subject.toLowerCase()
  if (!subject || !Number.isInteger(input.quota) || input.quota <= 0) return false

  const { rows } = await getPool().query(
    `INSERT INTO entitlements (chain, agent_id, subject, source, reference, expires_at, quota, metadata)
     VALUES ($1, $2, $3, 'free_quota', $4, $5, $6, $7)
     ON CONFLICT (chain, agent_id, subject, source, reference) DO NOTHING
     RETURNING id`,
    [chain, input.agentId, subject, input.reference, input.expiresAt ?? null, input.quota, JSON.stringify(input.metadata ?? {})],
  )
  const granted = rows.length > 0
  if (granted) {
    clearEntitlementCache(input.agentId, subject)
    log.info(`free quota granted: chain=${chain} agent=${input.agentId} subject=${subject} quota=${input.quota}`)
  }
  return granted
}

/**
 * 消耗一次配额（原子自增）。只有「未撤销 + 未过期 + 设了 quota 且未用尽」的行会
 * 被扣减；不限次 / 已用尽的授权行返回 false（不影响订阅 / owner 等其他判权路径）。
 *
 * 传入 `refId` 时走**幂等台账**（键 = refId，P6-2 G-7）：台账写入与 `used+1` 同事务，
 * 同一 refId 重放只扣一次并返回首次结果；该路径下 DB 错误向上抛出，供调用方做
 * 503 / fail-closed（不带 refId 的旧路径保持吞错返回 false 的语义）。
 */
export async function consumeEntitlement(
  subject: string,
  agentId: number,
  chain = 'central',
  refId?: string,
): Promise<boolean> {
  const sub = (subject || '').toLowerCase()
  if (!sub || sub === 'unknown') return false

  if (refId) {
    const client = await getPool().connect()
    try {
      await client.query('BEGIN')
      const ledger = await client.query(
        `INSERT INTO entitlement_consumptions (run_id, subject, agent_id, chain, consumed)
         VALUES ($1, $2, $3, $4, FALSE)
         ON CONFLICT (run_id) DO NOTHING
         RETURNING run_id`,
        [refId, sub, agentId, chain],
      )
      if (ledger.rows.length === 0) {
        // 重放：读取首次结果，不再扣减。
        const prev = await client.query(
          `SELECT consumed FROM entitlement_consumptions WHERE run_id = $1`,
          [refId],
        )
        await client.query('ROLLBACK')
        return prev.rows[0]?.consumed === true
      }
      const { rows } = await client.query(
        `UPDATE entitlements
            SET used = used + 1, updated_at = NOW()
          WHERE chain = $1 AND agent_id = $2 AND subject = $3
            AND revoked_at IS NULL
            AND (expires_at IS NULL OR expires_at > NOW())
            AND quota IS NOT NULL AND used < quota
          RETURNING id`,
        [chain, agentId, sub],
      )
      const consumed = rows.length > 0
      if (consumed) {
        await client.query(
          `UPDATE entitlement_consumptions SET consumed = TRUE WHERE run_id = $1`,
          [refId],
        )
      }
      await client.query('COMMIT')
      if (consumed) clearEntitlementCache(agentId, sub)
      return consumed
    } catch (err) {
      try {
        await client.query('ROLLBACK')
      } catch {
        /* 回滚失败忽略，保留原始错误 */
      }
      throw err
    } finally {
      client.release()
    }
  }

  try {
    const { rows } = await getPool().query(
      `UPDATE entitlements
          SET used = used + 1, updated_at = NOW()
        WHERE chain = $1 AND agent_id = $2 AND subject = $3
          AND revoked_at IS NULL
          AND (expires_at IS NULL OR expires_at > NOW())
          AND quota IS NOT NULL AND used < quota
        RETURNING id`,
      [chain, agentId, sub],
    )
    if (rows.length > 0) {
      clearEntitlementCache(agentId, sub)
      return true
    }
  } catch (err) {
    log.warn(`consumeEntitlement failed (agent=${agentId} chain=${chain}): ${(err as Error).message}`)
  }
  return false
}

/**
 * 撤销调用权（软删）。按 agencyId + 可选 subject / source / reference 过滤，
 * 返回受影响行数。
 */
export async function revokeEntitlement(input: {
  chain?: string
  agentId: number
  subject?: string
  source?: EntitlementSource
  reference?: string
}): Promise<number> {
  const chain = input.chain ?? 'central'
  const params: unknown[] = [chain, input.agentId]
  const where = ['chain = $1', 'agent_id = $2', 'revoked_at IS NULL']
  if (input.subject !== undefined) {
    params.push(input.subject.toLowerCase())
    where.push(`subject = $${params.length}`)
  }
  if (input.source !== undefined) {
    params.push(input.source)
    where.push(`source = $${params.length}`)
  }
  if (input.reference !== undefined) {
    params.push(input.reference)
    where.push(`reference = $${params.length}`)
  }
  const { rowCount } = await getPool().query(
    `UPDATE entitlements SET revoked_at = NOW(), updated_at = NOW() WHERE ${where.join(' AND ')}`,
    params,
  )
  clearEntitlementCache(input.agentId, input.subject)
  return rowCount ?? 0
}

/** 列出调用权（含已撤销 / 已过期，供运营排查）。无任何过滤条件时返回空数组。 */
export interface EntitlementFilter {
  chain?: string
  agentId?: number
  subject?: string
  source?: EntitlementSource
  /** 只看未撤销且未过期。 */
  activeOnly?: boolean
  limit?: number
}

export async function listEntitlements(filter: EntitlementFilter): Promise<EntitlementRow[]> {
  const params: unknown[] = []
  const where: string[] = []

  if (filter.chain) {
    params.push(filter.chain)
    where.push(`chain = $${params.length}`)
  }
  if (filter.agentId !== undefined) {
    params.push(filter.agentId)
    where.push(`agent_id = $${params.length}`)
  }
  if (filter.subject) {
    params.push(filter.subject.toLowerCase())
    where.push(`subject = $${params.length}`)
  }
  if (filter.source) {
    params.push(filter.source)
    where.push(`source = $${params.length}`)
  }
  if (filter.activeOnly) {
    where.push('revoked_at IS NULL AND (expires_at IS NULL OR expires_at > NOW())')
  }
  // 没有过滤条件时不做全表扫。
  if (where.length === 0) return []

  const limit = Math.min(Math.max(Math.trunc(filter.limit ?? 100), 1), 500)
  params.push(limit)

  const { rows } = await getPool().query(
    `SELECT * FROM entitlements
      WHERE ${where.join(' AND ')}
      ORDER BY created_at DESC
      LIMIT $${params.length}`,
    params,
  )
  return rows as EntitlementRow[]
}

export interface BulkGrantResult {
  granted: string[]
  failed: { subject: string; error: string }[]
}

/** 批量发放（免费额度 / 运营批次）：逐条幂等写入，单条失败不中断整批。 */
export async function grantEntitlements(
  input: Omit<GrantEntitlementInput, 'subject'> & { subjects: string[] },
): Promise<BulkGrantResult> {
  const seen = new Set<string>()
  const granted: string[] = []
  const failed: { subject: string; error: string }[] = []

  for (const raw of input.subjects) {
    const subject = String(raw ?? '').trim().toLowerCase()
    if (!subject) {
      failed.push({ subject: String(raw ?? ''), error: 'EMPTY_SUBJECT' })
      continue
    }
    if (seen.has(subject)) continue
    seen.add(subject)

    try {
      await grantEntitlement({ ...input, subject })
      granted.push(subject)
    } catch (err) {
      failed.push({ subject, error: (err as Error).message })
    }
  }

  log.info(
    `entitlements bulk grant: agent=${input.agentId} source=${input.source} granted=${granted.length} failed=${failed.length}`,
  )
  return { granted, failed }
}

/** P3-2c：G3/G2 → G4 端口薄绑定（hasActive/consume 直连原函数；30s 缓存与 clearEntitlementCache 留实现侧）。 */
export const entitlementPort: EntitlementPort = {
  hasActive: hasActiveEntitlement,
  consume: consumeEntitlement,
}
