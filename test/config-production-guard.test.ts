// ---------------------------------------------------------------------------
// Actora Gateway — 生产环境内部 token fail-fast（R7）
// ---------------------------------------------------------------------------
// 生产环境不允许以占位值 / 缺失值启动；CONVERSATION_SERVICE_TOKEN 与
// ORCHESTRATE_TOKEN 任一弱配置都必须让进程启动失败。
// 弱 token 名单与 Conversation Service 必须双端一致。
// ---------------------------------------------------------------------------
import { afterEach, describe, expect, it, vi } from 'vitest'

async function loadConfig(env: Record<string, string>) {
  vi.resetModules()
  for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value)
  return import('../src/config')
}

const VALID = {
  NODE_ENV: 'production',
  JWT_SECRET: 'jwt-strong-secret',
  CONVERSATION_SERVICE_TOKEN: 'conv-strong-token',
  ORCHESTRATE_TOKEN: 'orch-strong-token',
}

// 双端共用占位值；任一出现在生产中都必须拒绝启动。
const WEAK_VALUES = [
  'change-me-in-production',
  'change-me-match-gateway',
  'change-me-match-conversation-service',
  'actora-conv-internal-token-2026',
]

afterEach(() => {
  vi.unstubAllEnvs()
  vi.resetModules()
})

describe('config 生产 fail-fast', () => {
  for (const weak of WEAK_VALUES) {
    it(`CONVERSATION_SERVICE_TOKEN=${weak} → 拒绝启动`, async () => {
      await expect(
        loadConfig({ ...VALID, CONVERSATION_SERVICE_TOKEN: weak })
      ).rejects.toThrow(/CONVERSATION_SERVICE_TOKEN/)
    })

    it(`ORCHESTRATE_TOKEN=${weak} → 拒绝启动`, async () => {
      await expect(
        loadConfig({ ...VALID, ORCHESTRATE_TOKEN: weak })
      ).rejects.toThrow(/ORCHESTRATE_TOKEN/)
    })
  }

  it('两个 token 均缺失 → 同时报错', async () => {
    await expect(
      loadConfig({ ...VALID, CONVERSATION_SERVICE_TOKEN: '', ORCHESTRATE_TOKEN: '' })
    ).rejects.toThrow(/CONVERSATION_SERVICE_TOKEN.*ORCHESTRATE_TOKEN/)
  })

  it('有效 token → 正常加载', async () => {
    const mod = await loadConfig(VALID)
    expect(mod.config.orchestrateToken).toBe('orch-strong-token')
    expect(mod.config.conversationServiceToken).toBe('conv-strong-token')
  })
})
