// M6 前置 —— 把 DB 里所有 agentId 从 legacy 编号改写成 canonical 编号
// ---------------------------------------------------------------------------
// 输入：M2 产出的映射文件（{ entries: [{ chain, legacyId, canonicalId }] }）
// 行为（单事务，默认 dry-run）：
//   1. 校验：agents 表有 legacy 行、canonical id 未被占用、映射无重复；
//   2. 复制 agents 行到 canonical id（保留旧行直到子表改完，满足外键）；
//   3. 把带 chain 列的引用表 agent_id 从 legacy 改成 canonical；
//   4. 删除 legacy agents 行；
//   5. 报告不带 chain 列的表（无法区分 BSC#1 / Base#1，需人工处理）。
//
// 运行（在 gateway/ 下，读取 .env）：
//   node scripts/remap-canonical-agent-ids.mjs --mapping /tmp/mapping.json          # dry-run
//   node scripts/remap-canonical-agent-ids.mjs --mapping /tmp/mapping.json --apply  # 落库
// ---------------------------------------------------------------------------
import 'dotenv/config'
import pg from 'pg'
import fs from 'node:fs'
import path from 'node:path'

const args = process.argv.slice(2)
const apply = args.includes('--apply')
const mappingPath = args[args.indexOf('--mapping') + 1]

if (!mappingPath || mappingPath.startsWith('--')) {
  console.error('usage: node scripts/remap-canonical-agent-ids.mjs --mapping <file> [--apply]')
  process.exit(1)
}

/**
 * 动态发现引用 agents 的表：带 `agent_id`（整型）的表。
 * 再按是否带 `chain` 列二分：带 chain → 可安全改写；不带 → BSC#1 / Base#1 同号无法区分，只报告。
 * 不写死清单，避免生产库缺表/多表导致整笔事务回滚或漏改。
 */
async function discoverTables(client) {
  const { rows } = await client.query(
    `SELECT c.table_name,
            EXISTS (
              SELECT 1 FROM information_schema.columns k
              WHERE k.table_schema = 'public' AND k.table_name = c.table_name AND k.column_name = 'chain'
            ) AS has_chain
       FROM information_schema.columns c
      WHERE c.table_schema = 'public'
        AND c.column_name = 'agent_id'
        AND c.data_type IN ('integer', 'bigint', 'smallint')
      ORDER BY c.table_name`
  )
  return {
    scoped: rows.filter((r) => r.has_chain).map((r) => r.table_name),
    chainless: rows.filter((r) => !r.has_chain).map((r) => r.table_name),
  }
}

function loadEntries(file) {
  const raw = JSON.parse(fs.readFileSync(path.resolve(file), 'utf8'))
  const entries = Array.isArray(raw) ? raw : raw.entries
  if (!Array.isArray(entries) || entries.length === 0) throw new Error('mapping has no entries')
  return entries.map((e) => ({
    chain: String(e.chain),
    legacyId: Number(e.legacyId),
    canonicalId: Number(e.canonicalId),
  }))
}

function validate(entries) {
  const seen = new Set()
  for (const e of entries) {
    if (!e.chain || !Number.isInteger(e.legacyId) || !Number.isInteger(e.canonicalId)) {
      throw new Error(`bad entry: ${JSON.stringify(e)}`)
    }
    if (e.legacyId === e.canonicalId) throw new Error(`legacy == canonical for ${JSON.stringify(e)}`)
    const key = `${e.chain}:${e.legacyId}`
    if (seen.has(key)) throw new Error(`duplicate legacy id: ${key}`)
    seen.add(key)
  }
}

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL })

async function main() {
  const entries = loadEntries(mappingPath)
  validate(entries)
  console.log(`entries=${entries.length} mode=${apply ? 'APPLY' : 'DRY-RUN'}`)

  const client = await pool.connect()
  let tableTotals = new Map()
  const already = []
  try {
    await client.query('BEGIN')
    const { scoped, chainless } = await discoverTables(client)
    tableTotals = new Map(scoped.map((t) => [t, 0]))
    console.log(`chain-scoped tables: ${scoped.join(', ') || '(none)'}`)
    console.log(`chain-less tables  : ${chainless.join(', ') || '(none)'}`)

    for (const e of entries) {
      const { rows } = await client.query(
        `SELECT id, owner, legacy_agent_id FROM agents WHERE chain = $1 AND id = $2`,
        [e.chain, e.legacyId]
      )
      if (rows.length === 0) {
        const done = await client.query(
          `SELECT id FROM agents WHERE chain = $1 AND id = $2 AND legacy_agent_id = $3`,
          [e.chain, e.canonicalId, e.legacyId]
        )
        if (done.rows.length > 0) {
          already.push(`${e.chain}:${e.legacyId}→${e.canonicalId}`)
          continue
        }
        throw new Error(`agents row missing: ${e.chain}#${e.legacyId}`)
      }
      if (rows[0].legacy_agent_id !== null) {
        throw new Error(`agents row already migrated: ${e.chain}#${e.legacyId}`)
      }
      const conflict = await client.query(
        `SELECT 1 FROM agents WHERE chain = $1 AND id = $2`,
        [e.chain, e.canonicalId]
      )
      if (conflict.rows.length > 0) {
        throw new Error(`canonical id occupied: ${e.chain}#${e.canonicalId}`)
      }

      // 1) 复制父行到新 id（旧行保留，保证子表外键始终有效）
      await client.query('DROP TABLE IF EXISTS _agent_row')
      await client.query(
        `CREATE TEMP TABLE _agent_row ON COMMIT DROP AS
           SELECT * FROM agents WHERE chain = $1 AND id = $2`,
        [e.chain, e.legacyId]
      )
      await client.query(`UPDATE _agent_row SET id = $1, legacy_agent_id = $2`, [
        e.canonicalId,
        e.legacyId,
      ])
      await client.query(`INSERT INTO agents SELECT * FROM _agent_row`)
      await client.query('DROP TABLE _agent_row')

      // 2) 子表按链改写
      for (const table of scoped) {
        const r = await client.query(
          `UPDATE ${table} SET agent_id = $1 WHERE chain = $2 AND agent_id = $3`,
          [e.canonicalId, e.chain, e.legacyId]
        )
        tableTotals.set(table, (tableTotals.get(table) ?? 0) + r.rowCount)
      }

      // 3) 删除旧父行
      await client.query(`DELETE FROM agents WHERE chain = $1 AND id = $2`, [e.chain, e.legacyId])

      console.log(`  ${e.chain}#${e.legacyId} → ${e.canonicalId} (owner=${rows[0].owner})`)
    }

    // 4) 无 chain 列的表：只统计，不改写
    const legacyIds = [...new Set(entries.map((e) => e.legacyId))]
    for (const table of chainless) {
      const r = await client.query(
        `SELECT count(*)::int AS n FROM ${table} WHERE agent_id = ANY($1::int[])`,
        [legacyIds]
      )
      if (r.rows[0].n > 0) {
        console.warn(`  [manual] ${table}: ${r.rows[0].n} rows still reference legacy ids`)
      }
    }

    console.log('--- table updates')
    for (const [table, n] of tableTotals) if (n > 0) console.log(`  ${table}: ${n}`)
    if (already.length > 0) console.log(`--- already migrated (skipped): ${already.length}`)

    await client.query(apply ? 'COMMIT' : 'ROLLBACK')
    console.log(apply ? 'COMMITTED' : 'ROLLED BACK (dry-run)')
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {})
    throw err
  } finally {
    client.release()
    await pool.end()
  }
}

main().catch((err) => {
  console.error('FAILED:', err.message)
  process.exit(1)
})
