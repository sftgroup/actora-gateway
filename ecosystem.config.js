// P4：U1/U2 拆进程 + 按发布单元独立产物。
//   U1/U2 默认不启动 —— 只有显式设置 P4_ENABLE_UNITS=u1（或 u2 / u1,u2）才会注入。
//
// 运行产物（D2）：每个 app 跑自己的快照，而不是共享 gateway/dist。
//   script = <gateway>/.deploy/<app>/current/<entry>   （软链，路径跨 rev 恒定）
//   cwd    = <gateway>                                 （见下）
// 这样 --rollback 只需切 current + 重启，node 会在新进程里重新解析软链 → 真正切换运行代码。
// pm2 实测保存的是软链路径本身（不是 realpath），故 plain restart / startOrReload 都会生效。
//
// 两个必须保留的约束（否则健康检查必挂）：
//   1) cwd 必须停在 gateway/：src/config.ts 用 dotenv.config()（无 path，读 process.cwd()/.env），
//      离开 gateway/ 就读不到 DATABASE_URL 等运行时 env。
//   2) node_modules 由 Node 从脚本路径向上查找：快照在 gateway/.deploy/<app>/releases/<rev>/，
//      向上必然命中 gateway/node_modules，因此无需在快照内复制依赖（前提：脚本路径落在 gateway/ 下）。
const path = require('path')
const fs = require('fs')

/** gateway 根目录（本文件所在目录）。 */
const GATEWAY_DIR = __dirname

/** 日志目录（与 cwd 一致；显式绝对路径，避免 cwd 变化时日志乱跑）。 */
const LOG_DIR = path.join(GATEWAY_DIR, 'logs')

/**
 * 解析某发布单元的运行入口。
 * - 已产生快照：script 指向 .deploy/<app>/current/<entry>（软链），并提取 rev 供可观测。
 * - 尚未产生快照（首次引导）：回退到共享 dist/<entry>，保持与旧行为兼容。
 */
function releaseFor(app, entry) {
  const link = path.join(GATEWAY_DIR, '.deploy', app, 'current')
  try {
    const rev = path.basename(fs.realpathSync(link))
    const script = path.join(link, entry)
    if (fs.existsSync(script)) return { script, rev }
  } catch (_) {
    // current 不存在或软链悬空（未部署过该单元）→ 回退
  }
  return { script: path.join(GATEWAY_DIR, 'dist', entry), rev: 'dist' }
}

const enabledUnits = String(process.env.P4_ENABLE_UNITS || '')
  .split(',')
  .map((s) => s.trim().toLowerCase())
  .filter(Boolean)

// P6-0 骨架：组级进程开关（与 P4_ENABLE_UNITS 互不影响）。
const enabledGroups = String(process.env.P6_ENABLE_UNITS || '')
  .split(',')
  .map((s) => s.trim().toLowerCase())
  .filter(Boolean)

/** U1/U2 单进程配置：fork ×1，仅监听本机，内部调用仍指向壳 :3090。 */
function unitApp(unit, port, memoryMb) {
  const rel = releaseFor(unit, `entries/${unit}.js`)
  return {
    name: `actora-${unit}`,
    script: rel.script,
    cwd: GATEWAY_DIR,
    instances: 1,
    exec_mode: 'fork',
    env: {
      NODE_ENV: 'production',
      PORT: port,
      HOST: '127.0.0.1',
      GATEWAY_INTERNAL_URL: 'http://127.0.0.1:3090',
      // 可观测版本：由 current 软链实时解析得到，回滚/发版后 pm2 jlist 可见 rev 前进/回退。
      ACTORA_RELEASE_REV: rel.rev,
    },
    error_file: path.join(LOG_DIR, `${unit}-err.log`),
    out_file: path.join(LOG_DIR, `${unit}-out.log`),
    merge_logs: true,
    max_memory_restart: `${memoryMb}M`,
    node_args: `--max-old-space-size=${memoryMb}`,
  }
}

const gwRel = releaseFor('gateway', 'index.js')
const u3Rel = releaseFor('u3', 'entries/u3.js')

const apps = [{
  name: 'actora-gateway',
  script: gwRel.script,
  cwd: GATEWAY_DIR,
  instances: 2,
  exec_mode: 'cluster',
  env: {
    NODE_ENV: 'production',
    PORT: 3090,
    // P6-2d/R1：注入启用的组集合，供壳层守护互斥判据读取（index.ts 的
    // u2WorkersExternal）。P6_ENABLE_UNITS 在 pm2 启动时解析一次，改动后需
    // `pm2 startOrReload actora-gateway`；U2_SPLIT 本身仍从 gateway/.env 读取
    // （同 U3_REMOTE_CALLS 约定，勿写进 pm2 env 以免屏蔽 .env 回滚开关）。
    P6_ENABLE_UNITS: enabledGroups.join(','),
    ACTORA_RELEASE_REV: gwRel.rev,
  },
  error_file: path.join(LOG_DIR, 'err.log'),
  out_file: path.join(LOG_DIR, 'out.log'),
  merge_logs: true,
  max_memory_restart: '512M',
  node_args: '--max-old-space-size=512',
}, {
  // G8/U3：MCP（/mcp、/mcp-tools）与链上只读（/api/v1/chain）独立进程。
  // 单实例（内存紧张）；重启/回滚不影响 actora-gateway。
  // 跨域调用开关 U3_REMOTE_CALLS 只从 gateway/.env 读取（1=内部 HTTP，0=本地 import 回滚）。
  // 不要写进 pm2 env：dotenv 不覆盖已存在的变量，写在这里会让 .env 的取值永久失效。
  name: 'actora-u3',
  script: u3Rel.script,
  cwd: GATEWAY_DIR,
  instances: 1,
  exec_mode: 'fork',
  env: {
    NODE_ENV: 'production',
    PORT: 3093,
    HOST: '127.0.0.1',
    GATEWAY_INTERNAL_URL: 'http://127.0.0.1:3090',
    ACTORA_RELEASE_REV: u3Rel.rev,
  },
  error_file: path.join(LOG_DIR, 'u3-err.log'),
  out_file: path.join(LOG_DIR, 'u3-out.log'),
  merge_logs: true,
  max_memory_restart: '640M',
  node_args: '--max-old-space-size=512',
}]

// 内存预算（生产实测 7.5 GiB，可用 ~4.5G；串行发布）：gateway 2×512M + u3 640M
//   + u1 512M + u2 512M（P4）；P6 再拆 g4 512M + g3 512M（承接 u2）+ g5 384M。
// 同时启用多个单元时请确认可用内存，发版脚本按单元串行执行、只重启目标 app。
if (enabledUnits.includes('u1')) apps.push(unitApp('u1', 3091, 512))
if (enabledUnits.includes('u2')) apps.push(unitApp('u2', 3092, 512))

// ── P6：组级进程（默认不启动）──────────────────────────────────────────────
// 通过 P6_ENABLE_UNITS=g2,g4,g3,g5（或组合）显式注入，与 P4_ENABLE_UNITS 互不影响。
// 端口互斥：g2/u1 同 :3091、g3/u2 同 :3092 —— 切换拆分/回滚时只能启用其一，
// 不可同时设置 P4_ENABLE_UNITS=u1|u2 与 P6_ENABLE_UNITS=g2|g3（端口冲突）。
// g3 承接 u2 的 G3（P6-2b 提供 entries/g3.js），g5 从 u2 拆出（:3095）。
// 切流时须同时在 gateway/.env 设 U2_SPLIT=1，并让壳层不再启动 U2 守护（R1）。
if (enabledGroups.includes('g2')) apps.push(unitApp('g2', 3091, 512))
if (enabledGroups.includes('g4')) apps.push(unitApp('g4', 3094, 512))
if (enabledGroups.includes('g3')) apps.push(unitApp('g3', 3092, 512))
if (enabledGroups.includes('g5')) apps.push(unitApp('g5', 3095, 384))

module.exports = { apps }
