#!/usr/bin/env tsx
// ---------------------------------------------------------------------------
// MASTER_ENCRYPTION_KEY 在线重加密（一次性运维脚本）
// ---------------------------------------------------------------------------
// 背景：gateway 与 conversation-service 共用一把 64-hex 主密钥，加密静态存储的
// LLM 凭据。主密钥**不可直接替换**——替换前必须把存量密文全部用旧键解开、再用
// 新键重新加密，否则所有 BYOK Key 失效。
//
// 覆盖的列（两种历史格式并存，脚本已分别处理）：
//   gateway 格式 base64(IV[12] || authTag[16] || ciphertext)
//     · platform_api_keys.api_key        （管理员托管 key 池）
//     · tenant_api_keys.api_key          （租户 BYOK）
//   conversation 格式 hex(IV[12] || ciphertext || authTag[16])
//     · tenant_llm_configs.encrypted_key （租户持久 BYOK）
//     · chat_tasks.llm_api_key_enc       （单次任务携带的临时 BYOK，可空）
//
// 不含 `agent_payload_keys`：它由独立的 PAYLOAD_KEY_KEK 封装，密文自带 kekId，
// 轮换走 PAYLOAD_KEY_KEK_ID + PAYLOAD_KEY_KEK_PREVIOUS（见 lib/payload-key-crypto.ts）。
//
// 用法（在 gateway/ 下执行）：
//   # 1) 只验算法，不连库
//   OLD_MASTER_ENCRYPTION_KEY=<旧> NEW_MASTER_ENCRYPTION_KEY=<新> \
//     npx tsx scripts/rotate-master-key.ts --self-test
//
//   # 2) 预演：连库、逐行解密并校验，但不写库（默认行为）
//   OLD_MASTER_ENCRYPTION_KEY=<旧> NEW_MASTER_ENCRYPTION_KEY=<新> DATABASE_URL=<url> \
//     npx tsx scripts/rotate-master-key.ts
//
//   # 3) 实际写库（单事务；任一行失败则整体回滚，不产生部分轮换）
//   ...同上，追加 --apply
//
//   # 4) 写库成功后，把 gateway / conversation-service 的 .env 换成新键并重启
//   pm2 restart actora-gateway actora-conversation --update-env
//
// 退出码：0 = 成功（含预演）；1 = 失败（未写入任何行）；2 = 参数错误。
// 安全：脚本只输出行数与主键，绝不打印明文或密文。
// ---------------------------------------------------------------------------

import crypto from 'node:crypto'
import { Client } from 'pg'
import { decryptWithKey, encryptWithKey } from '@actora/sdk'

const IV_BYTES = 12
const TAG_BYTES = 16
const HEX_KEY_RE = /^[0-9a-f]{64}$/i

type RowFormat = 'gateway' | 'conversation'

interface Target {
  table: string
  pk: string
  column: string
  format: RowFormat
  note: string
}

const TARGETS: Target[] = [
  { table: 'platform_api_keys', pk: 'id', column: 'api_key', format: 'gateway', note: '平台托管 LLM key 池' },
  { table: 'tenant_api_keys', pk: 'id', column: 'api_key', format: 'gateway', note: '租户 BYOK' },
  { table: 'tenant_llm_configs', pk: 'tenant_address', column: 'encrypted_key', format: 'conversation', note: '租户持久 BYOK' },
  { table: 'chat_tasks', pk: 'id', column: 'llm_api_key_enc', format: 'conversation', note: '任务级临时 BYOK' },
]

// ── 两种历史格式的封装/解封 ────────────────────────────────────────────────

function gatewayDecrypt(ciphertext: string, keyHex: string): string {
  return decryptWithKey(ciphertext, keyHex)
}

function gatewayEncrypt(plaintext: string, keyHex: string): string {
  return encryptWithKey(plaintext, keyHex)
}

/** conversation-service：hex(IV || ciphertext || authTag)，主密钥按 hex 直接作 AES key。 */
function conversationDecrypt(ciphertext: string, keyHex: string): string {
  const buf = Buffer.from(ciphertext, 'hex')
  if (buf.length <= IV_BYTES + TAG_BYTES) throw new Error('ciphertext too short')
  const iv = buf.subarray(0, IV_BYTES)
  const authTag = buf.subarray(buf.length - TAG_BYTES)
  const body = buf.subarray(IV_BYTES, buf.length - TAG_BYTES)
  const decipher = crypto.createDecipheriv('aes-256-gcm', Buffer.from(keyHex, 'hex'), iv)
  decipher.setAuthTag(authTag)
  return Buffer.concat([decipher.update(body), decipher.final()]).toString('utf8')
}

function conversationEncrypt(plaintext: string, keyHex: string): string {
  const iv = crypto.randomBytes(IV_BYTES)
  const cipher = crypto.createCipheriv('aes-256-gcm', Buffer.from(keyHex, 'hex'), iv)
  const body = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
  return Buffer.concat([iv, body, cipher.getAuthTag()]).toString('hex')
}

function decryptValue(value: string, keyHex: string, format: RowFormat): string {
  return format === 'gateway' ? gatewayDecrypt(value, keyHex) : conversationDecrypt(value, keyHex)
}

function encryptValue(plaintext: string, keyHex: string, format: RowFormat): string {
  return format === 'gateway' ? gatewayEncrypt(plaintext, keyHex) : conversationEncrypt(plaintext, keyHex)
}

// ── 参数与环境 ────────────────────────────────────────────────────────────

interface Options {
  apply: boolean
  selfTest: boolean
  oldKey: string
  newKey: string
  databaseUrl: string
}

function parseOptions(argv: string[]): Options {
  const unknown = argv.filter((a) => a !== '--apply' && a !== '--self-test')
  if (unknown.length > 0) {
    throw new UsageError(`unknown argument(s): ${unknown.join(' ')}`)
  }

  const oldKey = process.env.OLD_MASTER_ENCRYPTION_KEY || ''
  const newKey = process.env.NEW_MASTER_ENCRYPTION_KEY || ''
  if (!HEX_KEY_RE.test(oldKey) || !HEX_KEY_RE.test(newKey)) {
    throw new UsageError('OLD_MASTER_ENCRYPTION_KEY / NEW_MASTER_ENCRYPTION_KEY must both be 64-char hex strings')
  }
  if (oldKey.toLowerCase() === newKey.toLowerCase()) {
    throw new UsageError('OLD_MASTER_ENCRYPTION_KEY and NEW_MASTER_ENCRYPTION_KEY are identical — nothing to rotate')
  }

  const selfTest = argv.includes('--self-test')
  const databaseUrl = process.env.DATABASE_URL || ''
  if (!selfTest && !databaseUrl) {
    throw new UsageError('DATABASE_URL is required (unless --self-test)')
  }

  return { apply: argv.includes('--apply'), selfTest, oldKey, newKey, databaseUrl }
}

class UsageError extends Error {}

// ── 自检（不连库） ─────────────────────────────────────────────────────────

function selfTest(oldKey: string, newKey: string): void {
  const samples: Array<{ format: RowFormat; plaintext: string }> = [
    { format: 'gateway', plaintext: 'sk-gateway-format-sample-0123456789' },
    { format: 'conversation', plaintext: 'sk-conversation-format-sample-0123456789' },
  ]

  for (const { format, plaintext } of samples) {
    const sealedOld = encryptValue(plaintext, oldKey, format)
    const opened = decryptValue(sealedOld, oldKey, format)
    if (opened !== plaintext) throw new Error(`[${format}] round-trip with OLD key failed`)

    const resealed = encryptValue(opened, newKey, format)
    const reopened = decryptValue(resealed, newKey, format)
    if (reopened !== plaintext) throw new Error(`[${format}] round-trip with NEW key failed`)

    let crossKeyRejected = false
    try {
      decryptValue(resealed, oldKey, format)
    } catch {
      crossKeyRejected = true
    }
    if (!crossKeyRejected) throw new Error(`[${format}] NEW-key ciphertext decrypted with OLD key — format assumption broken`)

    console.log(`[self-test] ${format}: OK`)
  }
}

// ── 主流程 ────────────────────────────────────────────────────────────────

interface PlannedRow {
  target: Target
  pk: string
  oldValue: string
  plaintext: string
  newValue: string
}

async function plan(client: Client, target: Target, oldKey: string, newKey: string): Promise<{ plan: PlannedRow[]; skipped?: string; failures: string[] }> {
  const relation = await client.query<{ oid: string | null }>(`SELECT to_regclass($1)::text AS oid`, [target.table])
  if (!relation.rows[0]?.oid) {
    return { plan: [], skipped: 'table not found', failures: [] }
  }

  const { rows } = await client.query<{ pk: string; val: string | null }>(
    `SELECT ${target.pk}::text AS pk, ${target.column}::text AS val
       FROM ${target.table}
      WHERE ${target.column} IS NOT NULL AND ${target.column} <> ''`,
  )

  const plan: PlannedRow[] = []
  const failures: string[] = []
  for (const row of rows) {
    try {
      const plaintext = decryptValue(String(row.val), oldKey, target.format)
      // 先确认新键能原样解回，再决定是否写库
      const newValue = encryptValue(plaintext, newKey, target.format)
      if (decryptValue(newValue, newKey, target.format) !== plaintext) {
        throw new Error('new-key round-trip mismatch')
      }
      plan.push({ target, pk: row.pk, oldValue: String(row.val), plaintext, newValue })
    } catch (err) {
      failures.push(`${target.table}.${target.column} pk=${row.pk}: ${(err as Error).message}`)
    }
  }
  return { plan, failures }
}

async function main(): Promise<void> {
  const opts = parseOptions(process.argv.slice(2))

  if (opts.selfTest) {
    selfTest(opts.oldKey, opts.newKey)
    console.log('[self-test] all formats OK — keys are usable')
    return
  }

  const client = new Client({ connectionString: opts.databaseUrl })
  await client.connect()

  try {
    // 第一遍：只读。任何一行失败都不写库，避免部分轮换。
    const planned: PlannedRow[] = []
    const failures: string[] = []
    for (const target of TARGETS) {
      const result = await plan(client, target, opts.oldKey, opts.newKey)
      if (result.skipped) {
        console.warn(`[skip] ${target.table}.${target.column} (${result.note}): ${result.skipped} — not in this database?`)
        continue
      }
      console.log(`[plan] ${target.table}.${target.column} (${target.note}): ${result.plan.length} row(s)`)
      planned.push(...result.plan)
      failures.push(...result.failures)
    }

    if (failures.length > 0) {
      console.error(`\n[fail] ${failures.length} row(s) cannot be decrypted with OLD key — nothing was written:`)
      for (const line of failures) console.error(`  - ${line}`)
      console.error('排查：确认 OLD_MASTER_ENCRYPTION_KEY 与库内密文的生产者一致；勿用错键重跑。')
      process.exitCode = 1
      return
    }

    if (planned.length === 0) {
      console.log('[done] no ciphertext rows found — nothing to rotate')
      return
    }

    if (!opts.apply) {
      console.log(`\n[dry-run] ${planned.length} row(s) would be re-encrypted. Re-run with --apply to write.`)
      return
    }

    // 第二遍：单事务写入。
    await client.query('BEGIN')
    try {
      for (const row of planned) {
        await client.query(
          `UPDATE ${row.target.table} SET ${row.target.column} = $1 WHERE ${row.target.pk} = $2`,
          [row.newValue, row.pk],
        )
      }
      await client.query('COMMIT')
    } catch (err) {
      await client.query('ROLLBACK')
      throw err
    }

    console.log(`\n[applied] ${planned.length} row(s) re-encrypted and committed.`)
    console.log('[next] 1) 把 gateway / conversation-service 的 .env 换成 NEW_MASTER_ENCRYPTION_KEY')
    console.log('[next] 2) pm2 restart actora-gateway actora-conversation --update-env')
    console.log('[next] 3) 冒烟：租户 BYOK 对话 + 平台 key 回退各一次；确认旧键已从所有副本移除')
  } finally {
    await client.end()
  }
}

main().catch((err: unknown) => {
  if (err instanceof UsageError) {
    console.error(`usage error: ${err.message}`)
    console.error('用法见脚本头部注释（--self-test / 预演 / --apply）')
    process.exit(2)
  }
  console.error(err instanceof Error ? err.message : err)
  process.exit(1)
})
