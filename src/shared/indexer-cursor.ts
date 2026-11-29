// ---------------------------------------------------------------------------
// Actora Gateway — indexer_cursors 唯一写入入口
// ---------------------------------------------------------------------------
// 所有链上索引器（agent / discovery / reputation / a2a）必须经本模块读写游标，
// 禁止在业务 service 里直接 INSERT/UPDATE indexer_cursors。
// 语义：游标只允许单调前进，避免并发或重放导致回扫（GREATEST）。
// ---------------------------------------------------------------------------

import { getPool } from '../lib/db'

export type CursorBlock = number | string | bigint

/** 读游标；无记录返回 null。 */
export async function readIndexerCursor(name: string, chain: string): Promise<number | null> {
  const { rows } = await getPool().query(
    `SELECT last_block FROM indexer_cursors WHERE name = $1 AND chain = $2`,
    [name, chain]
  )
  if (rows.length === 0) return null
  return Number(rows[0].last_block)
}

/** 推进游标（单调）。 */
export async function advanceIndexerCursor(
  name: string,
  chain: string,
  block: CursorBlock
): Promise<void> {
  await getPool().query(
    `INSERT INTO indexer_cursors (name, chain, last_block, updated_at)
     VALUES ($1, $2, $3, NOW())
     ON CONFLICT (name, chain) DO UPDATE SET
       last_block = GREATEST(indexer_cursors.last_block, EXCLUDED.last_block),
       updated_at = NOW()`,
    [name, chain, block]
  )
}
