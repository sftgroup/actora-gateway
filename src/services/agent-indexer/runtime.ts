// ---------------------------------------------------------------------------
// Actora Gateway — Agent Indexer / process-level runtime state
// ---------------------------------------------------------------------------

import { isPrimaryInstance } from '../../lib/instance'

export const pollTimers: NodeJS.Timeout[] = []

/** 集群下只让 0 号实例跑 indexer（见 lib/instance.ts）。 */
export const indexerOwner = isPrimaryInstance

/** 停止全部轮询（优雅退出 / 测试清理）。 */
export function stopSyncPollers(): void {
  for (const t of pollTimers) clearInterval(t)
  pollTimers.length = 0
}
