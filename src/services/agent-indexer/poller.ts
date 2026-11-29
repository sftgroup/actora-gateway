// ---------------------------------------------------------------------------
// Actora Gateway — Agent Indexer / generic eth_getLogs poller
// ---------------------------------------------------------------------------

import { ethers } from 'ethers'
import { config } from '../../config'
import type { ChainKey } from '../chain-config'
import { readIndexerCursor, advanceIndexerCursor } from '../../shared/indexer-cursor'
import {
  POLL_INTERVAL_MS,
  POLL_CHUNK_BLOCKS,
  POLL_HEAD_LAG,
  HISTORY_BACKFILL_DELAY_MS,
  fetchLogsAdaptive,
  isHeadLagError,
} from './logs'
import { pollTimers } from './runtime'
import { getSharedBlockNumber } from '../block-head-cache'

export function startLogPoller(opts: {
  label: string
  chain: ChainKey
  provider: ethers.JsonRpcProvider
  contract: ethers.Contract
  filter: ethers.DeferredTopicFilter | ethers.DeferredTopicFilter[]
  /**
   * 追加的 topics（从 topic1 起）。用于把服务端过滤下推到 RPC，
   * 例如 canonical IdentityRegistry 只订阅白名单 tokenId 的 Transfer，
   * 避免把共享单例上海量无关日志拉回来（BSC 上会直接触发 limit exceeded）。
   */
  extraTopics?: (string | string[] | null)[]
  /** 逐条处理事件；返回 Promise 时 poller 会等它落库后再推进游标。 */
  onLog: (log: ethers.EventLog) => void | Promise<void>
  /**
   * 持久化游标（`indexer_cursors`）。给了它，进程重启后从上次扫到的块续扫，
   * 停机窗口内的事件不会丢；首次运行从 `fromBlock` 起（0 = 从当前链头开始，避免扫全链）。
   */
  cursor?: { name: string; chain: ChainKey; fromBlock: number }
  /** 轮询间隔；默认 `POLL_INTERVAL_MS`，低频事件可放宽到 `LOW_FREQ_POLL_INTERVAL_MS`。 */
  intervalMs?: number
}): void {
  const { label, chain, provider, contract, filter, extraTopics, onLog, cursor } = opts
  const address = opts.contract.target as string
  const filters = Array.isArray(filter) ? filter : [filter]
  // topic0 = 事件签名哈希；本文件所有 filter 都不带索引参数过滤，直接取 fragment 即可
  // （DeferredTopicFilter.getTopicFilter() 返回 Promise，不能在这里同步用）。
  const topic0 = filters.map(f => f.fragment.topicHash)
  const topics = topic0.length === 1 ? [topic0[0]] : [topic0]
  const allTopics = extraTopics ? [...topics, ...extraTopics] : topics

  let lastBlock: number | null = null
  let running = false
  let lastWarnAt = 0
  let failures = 0
  let nextAttempt = 0

  const tick = async () => {
    if (running || Date.now() < nextAttempt) return
    running = true
    try {
      // 最新块高走跨进程共享缓存（Redis），避免 g2/g3/g4/g5 各自重复请求 eth_blockNumber。
      const latest = await getSharedBlockNumber(chain, () => provider.getBlockNumber())
      let safeLatest = Math.max(0, latest - POLL_HEAD_LAG)
      if (lastBlock === null) {
        // 有持久化游标 → 从上次扫到的块续扫（停机窗口的事件不丢）；否则首次运行，
        // 配了起始块就从起始块扫，未配则从当前链头开始（不扫全链）。
        const saved = cursor ? await readIndexerCursor(cursor.name, cursor.chain) : null
        if (saved !== null) {
          lastBlock = saved
          console.log(`[agent-indexer] ${label} resume from block ${saved}`)
        } else if (cursor && cursor.fromBlock > 0) {
          lastBlock = Math.min(cursor.fromBlock - 1, safeLatest)
          console.log(`[agent-indexer] ${label} history scan from block ${cursor.fromBlock}`)
        } else {
          lastBlock = safeLatest
          failures = 0
          return
        }
        failures = 0
      }
      // P1-2：单轮最多拉 N 个分块，积压留到下一轮（游标已逐块落库，不会漏事件）。
      // 否则一次部署 / 停机后的长积压会在一个 tick 内连发几十次 eth_getLogs 打满上游 RPM。
      const maxChunks = Math.max(1, config.indexerMaxChunksPerTick)
      let chunks = 0
      while (lastBlock < safeLatest && chunks < maxChunks) {
        chunks += 1
        const from = lastBlock + 1
        const to = Math.min(from + POLL_CHUNK_BLOCKS - 1, safeLatest)
        let logs: ethers.Log[]
        try {
          logs = await fetchLogsAdaptive(chain, from, to, (fromBlock, toBlock) =>
            provider.getLogs({ address, topics: allTopics, fromBlock, toBlock })
          )
        } catch (err) {
          // 负载均衡节点链头不一致：按最新链头收缩后重试，不计入失败退避。
          if (isHeadLagError(err)) {
            const refreshed = await provider.getBlockNumber().catch(() => null)
            const shrunk = Math.max(lastBlock, (refreshed ?? safeLatest) - POLL_HEAD_LAG)
            if (shrunk > lastBlock) {
              safeLatest = shrunk
              continue
            }
          }
          throw err
        }
        for (const log of logs) {
          let parsed
          try {
            parsed = contract.interface.parseLog({ topics: [...log.topics], data: log.data })
          } catch {
            continue
          }
          if (!parsed) continue
          // 等落库完成再推进游标：否则崩在 upsert 与写游标之间会永久漏掉该事件。
          await onLog({ ...log, args: parsed.args } as unknown as ethers.EventLog)
        }
        lastBlock = to
        if (cursor) {
          await advanceIndexerCursor(cursor.name, cursor.chain, to)
          // 追历史时逐块退避：与 sync*History 同口径，别把公共 RPC 的 60 rpm 打满。
          if (safeLatest - to > POLL_CHUNK_BLOCKS) {
            await new Promise((r) => setTimeout(r, HISTORY_BACKFILL_DELAY_MS))
          }
        }
      }
      failures = 0
    } catch (err) {
      // 限流 / 临时故障：指数退避（30s × 2^n，上限 300s），每分钟最多告警一次。
      failures = Math.min(failures + 1, 4)
      nextAttempt = Date.now() + Math.min(POLL_INTERVAL_MS * 2 ** failures, 300_000)
      if (Date.now() - lastWarnAt > 60_000) {
        lastWarnAt = Date.now()
        console.warn(`[agent-indexer] ${label} poll failed:`, (err as Error).message)
      }
    } finally {
      running = false
    }
  }

  const timer = setInterval(() => { void tick() }, opts.intervalMs ?? POLL_INTERVAL_MS)
  timer.unref?.()
  pollTimers.push(timer)
}
