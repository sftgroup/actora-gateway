// Actora Gateway — A2A worker 降载（P0-1 / P0-2）单测。
// 覆盖：读链目标选择（无待办 → 零 agent、DB ∪ 链上取并集去重、未知 id 丢弃、上限），
// 以及单实例 / 开关门禁（A2A_WORKER_ENABLED=false、NODE_APP_INSTANCE=1 不启动）。
import { describe, it, expect, afterEach, vi } from 'vitest'
import { config } from '../src/config'
import {
  getWorkerStatus,
  selectPollTargets,
  startA2AWorker,
  stopA2AWorker,
  type AgentInfo,
} from '../src/services/a2a-worker'
import {
  A2A_POLL_INTERVAL_DEFAULT_MS,
  A2A_POLL_INTERVAL_MAX_MS,
  A2A_POLL_INTERVAL_MIN_MS,
  resolveA2APollIntervalMs,
} from '../src/services/a2a/constants'

const agents: AgentInfo[] = [
  { id: 1, name: 'Agent One', owner: '0xaaa', description: '' },
  { id: 2, name: 'Agent Two', owner: '0xbbb', description: '' },
  { id: 3, name: 'Agent Three', owner: '0xccc', description: '' },
  { id: 4, name: 'Agent Four', owner: '0xddd', description: '' },
]

describe('selectPollTargets — 只对可能有待办的 agent 读链（P0-2）', () => {
  it('DB 与链上都没有待办 → 空数组（本轮零 eth_call）', () => {
    expect(selectPollTargets(agents, [], [])).toEqual([])
  })

  it('3 个 agent 待办 → 单轮 3 个读链目标', () => {
    const targets = selectPollTargets(agents, [1, 2, 3], [])
    expect(targets.map((a) => a.id)).toEqual([1, 2, 3])
  })

  it('DB 待办 ∪ TaskCreated 事件涉及 agent，去重', () => {
    const targets = selectPollTargets(agents, [1, 2], [2, 3])
    expect(targets.map((a) => a.id).sort()).toEqual([1, 2, 3])
  })

  it('丢弃 agents 表里不存在的 id（避免读无关/已删除 agent）', () => {
    const targets = selectPollTargets(agents, [99], [1])
    expect(targets.map((a) => a.id)).toEqual([1])
  })

  it('读链目标有上限（MAX_READ_AGENTS=10）', () => {
    const many: AgentInfo[] = Array.from({ length: 25 }, (_, i) => ({
      id: i + 1,
      name: `a${i}`,
      owner: '',
      description: '',
    }))
    const targets = selectPollTargets(many, many.map((a) => a.id), [])
    expect(targets).toHaveLength(10)
  })
})

describe('resolveA2APollIntervalMs — 轮询间隔 env 可配并收敛到 60–120s', () => {
  it('未配置 / 空串 / 非法 / 非正数 → 默认 60s', () => {
    expect(resolveA2APollIntervalMs(undefined)).toBe(A2A_POLL_INTERVAL_DEFAULT_MS)
    expect(resolveA2APollIntervalMs('')).toBe(A2A_POLL_INTERVAL_DEFAULT_MS)
    expect(resolveA2APollIntervalMs('abc')).toBe(A2A_POLL_INTERVAL_DEFAULT_MS)
    expect(resolveA2APollIntervalMs('0')).toBe(A2A_POLL_INTERVAL_DEFAULT_MS)
    expect(resolveA2APollIntervalMs('-5000')).toBe(A2A_POLL_INTERVAL_DEFAULT_MS)
    expect(A2A_POLL_INTERVAL_DEFAULT_MS).toBe(60_000)
  })

  it('区间内的配置值原样生效（90s）', () => {
    expect(resolveA2APollIntervalMs('90000')).toBe(90_000)
  })

  it('低于下限（30s）→ 收敛到 60s（不再每 30s 轮询）', () => {
    expect(resolveA2APollIntervalMs('30000')).toBe(A2A_POLL_INTERVAL_MIN_MS)
    expect(resolveA2APollIntervalMs('30000')).toBe(60_000)
  })

  it('高于上限 → 收敛到 120s', () => {
    expect(resolveA2APollIntervalMs('600000')).toBe(A2A_POLL_INTERVAL_MAX_MS)
    expect(resolveA2APollIntervalMs('600000')).toBe(120_000)
  })
})

describe('startA2AWorker — 单实例 / 开关门禁（P0-1）', () => {
  const savedEnabled = config.a2aWorkerEnabled
  const savedInstance = process.env.NODE_APP_INSTANCE

  afterEach(() => {
    stopA2AWorker()
    config.a2aWorkerEnabled = savedEnabled
    if (savedInstance === undefined) delete process.env.NODE_APP_INSTANCE
    else process.env.NODE_APP_INSTANCE = savedInstance
  })

  it('A2A_WORKER_ENABLED=false → 不启动轮询', () => {
    config.a2aWorkerEnabled = false
    delete process.env.NODE_APP_INSTANCE
    startA2AWorker()
    expect(getWorkerStatus().running).toBe(false)
  })

  it('非 0 号实例（NODE_APP_INSTANCE=1）→ 不启动轮询', () => {
    config.a2aWorkerEnabled = true
    process.env.NODE_APP_INSTANCE = '1'
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    startA2AWorker()
    expect(getWorkerStatus().running).toBe(false)
    expect(log.mock.calls.map((c) => String(c[0])).join('\n')).toContain('skipped')
    log.mockRestore()
  })
})
