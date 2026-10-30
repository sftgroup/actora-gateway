#!/usr/bin/env tsx
// ---------------------------------------------------------------------------
// resign-receipts.ts — 未签名回执补签（运维脚本）
// ---------------------------------------------------------------------------
// 背景：SETTLEMENT_WRITER_PRIVATE_KEY 缺失时，回执照常落库但 issuer/signature
// 为空（signed=false）。私钥补齐后，历史记录不会自动补签，需要显式执行本脚本。
//
// 用法（默认预演，不写库）：
//   node/tsx scripts/resign-receipts.ts --chain=bsc --limit=200
//   node/tsx scripts/resign-receipts.ts --chain=bsc --limit=200 --apply
//   node/tsx scripts/resign-receipts.ts --receipt-id=<uuid> --apply
//
// 环境变量：DATABASE_URL、SETTLEMENT_WRITER_PRIVATE_KEY
// 退出码：0 = 全部成功（或预演完成）；1 = 存在失败；2 = 参数 / 环境错误。
//
// 补签只写入 issuer / signature，不改任何承诺字段；哈希由此刻的字段重算，
// 与 verifyReceipt 的口径完全一致（共用 receiptHashOfStored）。
// ---------------------------------------------------------------------------

import { config } from '../src/config'
import { closePool, getPool } from '../src/lib/db'
import {
  listUnsignedReceipts,
  receiptHashOfStored,
  signStoredReceipt,
} from '../src/services/receipts'

interface Args {
  chain?: string
  limit: number
  receiptId?: string
  apply: boolean
}

const PRIVATE_KEY_RE = /^0x[0-9a-fA-F]{64}$/

function parseArgs(argv: string[]): Args | null {
  const args: Args = { limit: 100, apply: false }
  for (let i = 0; i < argv.length; i += 1) {
    const raw = argv[i]
    const [flag, inline] = raw.includes('=') ? raw.split(/=(.*)/s) : [raw, undefined]
    const value = (): string | undefined => (inline !== undefined ? inline : argv[++i])
    switch (flag) {
      case '--chain': {
        const v = value()
        if (!v) return null
        args.chain = v
        break
      }
      case '--limit': {
        const v = Number(value())
        if (!Number.isFinite(v) || v <= 0) return null
        args.limit = Math.trunc(v)
        break
      }
      case '--receipt-id': {
        const v = value()
        if (!v) return null
        args.receiptId = v
        break
      }
      case '--apply':
        args.apply = true
        break
      default:
        return null
    }
  }
  return args
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2))
  if (!args) {
    console.error(
      'usage: tsx scripts/resign-receipts.ts [--chain=bsc] [--limit=100] [--receipt-id=<uuid>] [--apply]',
    )
    process.exit(2)
  }
  if (!PRIVATE_KEY_RE.test(config.settlementWriterPrivateKey)) {
    console.error('SETTLEMENT_WRITER_PRIVATE_KEY is missing or malformed (expected 0x + 64 hex chars)')
    process.exit(2)
  }

  const rows = await listUnsignedReceipts({
    chain: args.chain,
    limit: args.limit,
    receiptId: args.receiptId,
  })

  console.log(
    `${args.apply ? 'APPLY' : 'DRY-RUN'} — unsigned receipts: ${rows.length}` +
      (args.chain ? ` (chain=${args.chain})` : ''),
  )

  let signed = 0
  let failed = 0
  for (const receipt of rows) {
    const { issuer, signature } = await signStoredReceipt(receipt)
    if (!issuer || !signature) {
      failed += 1
      console.error(`  FAIL ${receipt.receiptId} (chain=${receipt.chain})`)
      continue
    }

    if (args.apply) {
      const { rowCount } = await getPool().query(
        `UPDATE receipts SET issuer = $1, signature = $2
          WHERE receipt_id = $3 AND (issuer IS NULL OR issuer = '')`,
        [issuer, signature, receipt.receiptId],
      )
      if (!rowCount) {
        failed += 1
        console.error(`  FAIL ${receipt.receiptId} (already signed concurrently)`)
        continue
      }
    }

    signed += 1
    console.log(
      `  ${args.apply ? 'SIGNED' : 'WOULD SIGN'} ${receipt.receiptId} ` +
        `issuer=${issuer} hash=${receiptHashOfStored(receipt)}`,
    )
  }

  console.log(`done: signed=${signed} failed=${failed}${args.apply ? '' : ' (dry-run, no writes)'}`)
  await closePool()
  process.exit(failed > 0 ? 1 : 0)
}

main().catch(async (err) => {
  console.error(err instanceof Error ? err.message : err)
  await closePool().catch(() => {})
  process.exit(1)
})
