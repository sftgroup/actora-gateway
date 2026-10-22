#!/usr/bin/env node
// ---------------------------------------------------------------------------
// Actora Gateway — P4.6 运维告警检查（只读）
// ---------------------------------------------------------------------------
// 用法：
//   node scripts/alert-check.mjs [--json] [--window-min=15]
// 退出码：0 = 正常 / 跳过；2 = 超过阈值；1 = 查询失败。
//
// 统计口径（DATABASE_URL 缺失 → 打印 skip 并退出 0）：
//   * 自动续订连续失败：aa_auto_renew 中 renew_fail_count >= ALERT_RENEW_FAIL_MIN
//     且在窗口内更新过的行；任意一行即告警（ALERT_RENEW_FAIL_MAX 默认 0）。
//   * 503 RPM_EXHAUSTED：窗口内持久化错误文本含 RPM_EXHAUSTED 的记录数
//     （aa_auto_renew.last_renew_err + a2a_task_results.error_message）。
//   * RPC -32005：同上，匹配 "-32005"。
//
// 说明：网关没有逐请求访问日志表，RPM/限流计数只能取自持久化的失败原因；
// 若另有 journald/日志平台，请在 DEPLOYMENT.md 的同一小节按日志再交叉一次。
// ---------------------------------------------------------------------------

import process from 'node:process'
import pg from 'pg'

const { Client } = pg

function parseArgs(argv) {
  const out = { json: false, help: false, windowMin: undefined }
  for (const arg of argv) {
    if (arg === '--json') out.json = true
    else if (arg === '--help' || arg === '-h') out.help = true
    else if (arg.startsWith('--window-min=')) out.windowMin = Number(arg.slice('--window-min='.length))
  }
  return out
}

function envInt(name, fallback) {
  const raw = process.env[name]
  if (raw === undefined || raw === '') return fallback
  const n = Number(raw)
  return Number.isFinite(n) && n >= 0 ? Math.trunc(n) : fallback
}

function num(value, fallback) {
  return Number.isFinite(value) ? Math.trunc(value) : fallback
}

const args = parseArgs(process.argv.slice(2))
if (args.help) {
  console.log('usage: node scripts/alert-check.mjs [--json] [--window-min=15]')
  console.log('env: DATABASE_URL, ALERT_WINDOW_MIN, ALERT_RENEW_FAIL_MIN, ALERT_RENEW_FAIL_MAX,')
  console.log('     ALERT_RPM_EXHAUSTED_MAX, ALERT_RPC_32005_MAX')
  process.exit(0)
}

const databaseUrl = (process.env.DATABASE_URL || '').trim()
if (!databaseUrl) {
  const msg = 'skip: DATABASE_URL is not set (alert-check 只读检查未执行)'
  if (args.json) console.log(JSON.stringify({ skipped: true, reason: 'DATABASE_URL not set' }))
  else console.log(`[alert-check] ${msg}`)
  process.exit(0)
}

const windowMin = num(args.windowMin ?? envInt('ALERT_WINDOW_MIN', 15), 15)
const renewFailMin = envInt('ALERT_RENEW_FAIL_MIN', 3)
const renewFailMax = envInt('ALERT_RENEW_FAIL_MAX', 0)
const rpmMax = envInt('ALERT_RPM_EXHAUSTED_MAX', 5)
const rpcMax = envInt('ALERT_RPC_32005_MAX', 10)

const WINDOW = "NOW() - ($1 * INTERVAL '1 minute')"

const SQL_RENEW_FAILURES = `
  SELECT subscriber, agent_id, plan_id, chain, renew_fail_count, renew_status,
         last_renew_err, updated_at
    FROM aa_auto_renew
   WHERE updated_at >= ${WINDOW}
     AND renew_fail_count >= $2
   ORDER BY renew_fail_count DESC, updated_at DESC
   LIMIT 50`

const SQL_AA_ERROR_COUNT = `
  SELECT COUNT(*)::int AS n
    FROM aa_auto_renew
   WHERE updated_at >= ${WINDOW}
     AND last_renew_err ILIKE $2`

const SQL_A2A_ERROR_COUNT = `
  SELECT COUNT(*)::int AS n
    FROM a2a_task_results
   WHERE created_at >= ${WINDOW}
     AND error_message ILIKE $2`

async function countBy(client, sql, pattern) {
  const { rows } = await client.query(sql, [windowMin, pattern])
  return Number(rows[0]?.n ?? 0)
}

async function main() {
  const client = new Client({ connectionString: databaseUrl })
  await client.connect()
  try {
    const renewRes = await client.query(SQL_RENEW_FAILURES, [windowMin, renewFailMin])
    const renewRows = renewRes.rows.map((r) => ({
      subscriber: r.subscriber,
      agentId: Number(r.agent_id),
      planId: Number(r.plan_id),
      chain: r.chain,
      renewFailCount: Number(r.renew_fail_count),
      renewStatus: r.renew_status,
      lastError: r.last_renew_err,
      updatedAt: r.updated_at instanceof Date ? r.updated_at.toISOString() : String(r.updated_at),
    }))

    const aaRpm = await countBy(client, SQL_AA_ERROR_COUNT, '%RPM_EXHAUSTED%')
    const a2aRpm = await countBy(client, SQL_A2A_ERROR_COUNT, '%RPM_EXHAUSTED%')
    const aaRpc = await countBy(client, SQL_AA_ERROR_COUNT, '%-32005%')
    const a2aRpc = await countBy(client, SQL_A2A_ERROR_COUNT, '%-32005%')

    const checks = {
      autoRenewConsecutiveFailures: {
        count: renewRows.length,
        threshold: renewFailMax,
        minFailCount: renewFailMin,
        rows: renewRows,
      },
      rpmExhausted: {
        count: aaRpm + a2aRpm,
        threshold: rpmMax,
        breakdown: { aaAutoRenew: aaRpm, a2aTaskResults: a2aRpm },
      },
      rpc32005: {
        count: aaRpc + a2aRpc,
        threshold: rpcMax,
        breakdown: { aaAutoRenew: aaRpc, a2aTaskResults: a2aRpc },
      },
    }

    const violations = []
    if (checks.autoRenewConsecutiveFailures.count > renewFailMax) {
      violations.push({
        check: 'autoRenewConsecutiveFailures',
        message: `${checks.autoRenewConsecutiveFailures.count} 个自动续订登记连续失败 >= ${renewFailMin} 次（窗口 ${windowMin} 分钟）`,
      })
    }
    if (checks.rpmExhausted.count > rpmMax) {
      violations.push({
        check: 'rpmExhausted',
        message: `RPM_EXHAUSTED 记录 ${checks.rpmExhausted.count} 条 > 阈值 ${rpmMax}`,
      })
    }
    if (checks.rpc32005.count > rpcMax) {
      violations.push({
        check: 'rpc32005',
        message: `RPC -32005 记录 ${checks.rpc32005.count} 条 > 阈值 ${rpcMax}`,
      })
    }

    const report = {
      ok: violations.length === 0,
      checkedAt: new Date().toISOString(),
      windowMin,
      thresholds: {
        renewFailMin,
        renewFailMax,
        rpmExhaustedMax: rpmMax,
        rpc32005Max: rpcMax,
      },
      checks,
      violations,
    }

    if (args.json) {
      console.log(JSON.stringify(report, null, 2))
    } else {
      console.log(`[alert-check] window=${windowMin}min at ${report.checkedAt}`)
      console.log(
        `  auto-renew consecutive failures: ${checks.autoRenewConsecutiveFailures.count} ` +
          `(fail>=${renewFailMin}, max=${renewFailMax})`,
      )
      for (const row of renewRows) {
        console.log(
          `    - ${row.subscriber} agent=${row.agentId} plan=${row.planId} chain=${row.chain} ` +
            `fail=${row.renewFailCount} status=${row.renewStatus} err=${String(row.lastError ?? '').slice(0, 160)}`,
        )
      }
      console.log(
        `  503 RPM_EXHAUSTED: ${checks.rpmExhausted.count} (max=${rpmMax}) ` +
          `[aa=${aaRpm}, a2a=${a2aRpm}]`,
      )
      console.log(
        `  RPC -32005: ${checks.rpc32005.count} (max=${rpcMax}) ` +
          `[aa=${aaRpc}, a2a=${a2aRpc}]`,
      )
      if (violations.length === 0) console.log('[alert-check] OK')
      else for (const v of violations) console.log(`[alert-check] ALERT ${v.check}: ${v.message}`)
    }

    process.exitCode = violations.length === 0 ? 0 : 2
  } finally {
    await client.end().catch(() => {})
  }
}

main().catch((err) => {
  console.error(`[alert-check] query failed: ${err instanceof Error ? err.message : err}`)
  process.exit(1)
})
