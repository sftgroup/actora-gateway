// ---------------------------------------------------------------------------
// Actora Gateway — /internal/v1 幂等执行器
// ---------------------------------------------------------------------------
// 契约见 docs/INTERNAL_API.md §4：幂等记录落库，且与业务写入同事务。
//
//   · 作用域 = 调用方 + 端点路径；去重窗口 24h（键由调用方生成，窗口内同键同体
//     返回首次响应，同键异体 409）；
//   · 幂等占位与业务写入在同一事务内完成：业务写入失败会连同占位一起回滚，
//     调用方重试不会因为「占了位但没写成功」而丢事件；
//   · 并发同键：唯一索引 + ON CONFLICT DO NOTHING 串行化，后者读到已提交的首
//     次响应并重放。
// ---------------------------------------------------------------------------

import { createHash } from 'node:crypto'
import { getPool } from '../lib/db'

/** 事务内的最小 DB 句柄（pg Pool / PoolClient 均可结构化满足）。 */
export interface SqlClient {
  query(
    text: string,
    values?: unknown[],
  ): Promise<{ rowCount: number | null; rows: Array<Record<string, unknown>> }>
}

interface SqlPool {
  connect(): Promise<SqlClient & { release(): void }>
}

/** 同键异体：不执行副作用，调用方映射为 409 IDEMPOTENCY_MISMATCH。 */
export class IdempotencyMismatchError extends Error {
  constructor() {
    super('idempotency key was reused with a different request body')
    this.name = 'IdempotencyMismatchError'
  }
}

export interface IdempotentExecution {
  statusCode: number
  response: unknown
}

export interface IdempotentResult extends IdempotentExecution {
  /** true = 命中首次响应（重放），本次未执行副作用。 */
  replay: boolean
  idempotencyKey: string
}

/** 稳定序列化：对象键排序后再哈希，避免字段顺序影响「同体」判定。 */
function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null'
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`
  const obj = value as Record<string, unknown>
  return `{${Object.keys(obj)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`)
    .join(',')}}`
}

export function stableHash(value: unknown): string {
  return createHash('sha256').update(stableStringify(value ?? {})).digest('hex')
}

/**
 * 在事务内执行一次幂等写：先占位，再跑业务写入，最后把首次响应写回台账。
 * 业务写入抛错时整体回滚（占位不保留），调用方可安全重试。
 */
export async function runIdempotent(input: {
  scope: string
  key: string
  payload: unknown
  execute: (client: SqlClient) => Promise<IdempotentExecution>
}): Promise<IdempotentResult> {
  const hash = stableHash(input.payload)
  const pool = getPool() as unknown as SqlPool
  const client = await pool.connect()

  try {
    await client.query('BEGIN')

    const claim = await client.query(
      `INSERT INTO internal_idempotency (scope, idem_key, request_hash, status_code)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (scope, idem_key) DO NOTHING
       RETURNING scope`,
      [input.scope, input.key, hash, 0],
    )

    if ((claim.rowCount ?? 0) === 0) {
      const { rows } = await client.query(
        `SELECT request_hash, status_code, response
           FROM internal_idempotency
          WHERE scope = $1 AND idem_key = $2`,
        [input.scope, input.key],
      )
      const row = rows[0]
      if (!row) throw new Error('idempotency record missing after conflict')
      if (row.request_hash !== hash) throw new IdempotencyMismatchError()

      await client.query('COMMIT')
      return {
        replay: true,
        idempotencyKey: input.key,
        statusCode: Number(row.status_code) || 202,
        response: row.response ?? null,
      }
    }

    const execution = await input.execute(client)
    await client.query(
      `UPDATE internal_idempotency
          SET status_code = $3, response = $4
        WHERE scope = $1 AND idem_key = $2`,
      [input.scope, input.key, execution.statusCode, execution.response ?? null],
    )
    await client.query('COMMIT')

    return { replay: false, idempotencyKey: input.key, ...execution }
  } catch (err) {
    try {
      await client.query('ROLLBACK')
    } catch {
      /* 连接可能已断开，回滚失败不影响向上抛出原始错误 */
    }
    throw err
  } finally {
    client.release()
  }
}
