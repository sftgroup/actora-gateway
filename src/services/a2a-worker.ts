// ---------------------------------------------------------------------------
// Actora Gateway — A2A Task Worker（薄门面）
// ---------------------------------------------------------------------------
// 实现已拆分到 ./a2a/：
//   constants / discovery / worker / ranking / expiry / tools /
//   process-task / tool-exec / a2a-reader / llm / prompts
// 本文件仅保留原有导出（routes/a2a.ts 与单测从 '../services/a2a-worker' 导入）。
// ---------------------------------------------------------------------------

/** P4.5 纯排序函数（单测入口；实现见 services/a2a-ranking.ts）。 */
export { rankAgentsByPaymentReputation } from './a2a-ranking'

export type { AgentInfo } from './a2a/constants'

export { startA2AWorker, stopA2AWorker, getWorkerStatus } from './a2a/worker'

export { selectPollTargets } from './a2a/discovery'
