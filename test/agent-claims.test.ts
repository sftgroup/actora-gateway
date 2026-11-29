// Actora Gateway — Agent Claim API 单测（P2.2）
// 覆盖：challenge 成功 / 非 owner 403 / 候选池开关（默认放行、=1 时 404）；
//       claim 验签失败 401 / 重复认领 409 / 链读失败 502 / 成功写两张表并标记 used_at。
// 链读与 DB 全部 mock，无真实网络 / 数据库。
import { describe, it, expect, beforeEach, vi } from 'vitest'
import express from 'express'
import request from 'supertest'
import { privateKeyToAccount } from 'viem/accounts'

const queryMock = vi.hoisted(() => vi.fn())
const clientQueryMock = vi.hoisted(() => vi.fn())
const releaseMock = vi.hoisted(() => vi.fn())
const connectMock = vi.hoisted(() => vi.fn())
const readAgentOwnerMock = vi.hoisted(() => vi.fn())
const syncClaimedAgentMock = vi.hoisted(() => vi.fn())
const claimGate = vi.hoisted(() => ({ requireCandidate: false }))

vi.mock('../src/lib/db', () => ({
  getPool: () => ({ query: queryMock, connect: connectMock }),
}))

// 只覆盖认领闸门开关，其余配置保持真实值。
vi.mock('../src/config', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/config')>()
  return {
    ...actual,
    config: Object.defineProperty({ ...actual.config }, 'agentClaimRequireCandidate', {
      get: () => claimGate.requireCandidate,
    }),
  }
})

// 部分 mock：保留 parseAgentChain / parseAgentId 等纯函数，只替换链读。
vi.mock('../src/services/agent-chain', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/services/agent-chain')>()
  return { ...actual, readAgentOwner: readAgentOwnerMock }
})

// 认领后按 id 强制索引：单测不连链，只断言被调用 / 失败不影响认领。
vi.mock('../src/services/agent-indexer', () => ({ syncClaimedAgent: syncClaimedAgentMock }))

import claimsRouter from '../src/routes/agent-claims'

const app = express()
app.use(express.json())
app.use('/api/v1/agent-claims', claimsRouter)

const account = privateKeyToAccount(
  '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d',
)
const OWNER = account.address
const OTHER = '0x1111111111111111111111111111111111111111'
const NONCE = 'a'.repeat(64)

function makeChallenge(overrides: Record<string, unknown> = {}) {
  const expiresAt = new Date(Date.now() + 5 * 60 * 1000).toISOString()
  const message = [
    'Actora Agent Claim',
    'chain: bsc',
    'agentId: 7',
    `owner: ${OWNER}`,
    `nonce: ${NONCE}`,
    `expiresAt: ${expiresAt}`,
  ].join('\n')
  return {
    nonce: NONCE,
    chain: 'bsc',
    agent_id: 7,
    owner_address: OWNER,
    message,
    expires_at: expiresAt,
    used_at: null,
    ...overrides,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  claimGate.requireCandidate = false
  queryMock.mockReset()
  clientQueryMock.mockReset()
  connectMock.mockReset()
  readAgentOwnerMock.mockReset()
  syncClaimedAgentMock.mockReset()
  syncClaimedAgentMock.mockResolvedValue(true)

  queryMock.mockResolvedValue({ rows: [], rowCount: 1 })
  clientQueryMock.mockResolvedValue({ rows: [], rowCount: 1 })
  releaseMock.mockReset()
  connectMock.mockResolvedValue({ query: clientQueryMock, release: releaseMock })
  readAgentOwnerMock.mockResolvedValue(OWNER)
})

describe('POST /api/v1/agent-claims/challenge', () => {
  it('owner 且已在候选池 → 返回 nonce / message / expiresAt 并落库', async () => {
    claimGate.requireCandidate = true
    queryMock.mockImplementation(async (sql: string) =>
      String(sql).includes('FROM agent_candidates')
        ? { rows: [{ '?column?': 1 }], rowCount: 1 }
        : { rows: [], rowCount: 1 },
    )

    const res = await request(app)
      .post('/api/v1/agent-claims/challenge')
      .send({ chain: 'bsc', agentId: 7, ownerAddress: OWNER })

    expect(res.status).toBe(200)
    expect(res.body.nonce).toMatch(/^[0-9a-f]{64}$/)
    expect(res.body.message).toContain('chain: bsc')
    expect(res.body.message).toContain('agentId: 7')
    expect(res.body.message).toContain(`owner: ${OWNER}`)
    expect(res.body.message).toContain(`nonce: ${res.body.nonce}`)
    expect(res.body.message).toContain(`expiresAt: ${res.body.expiresAt}`)

    const insert = queryMock.mock.calls.find(([sql]) =>
      String(sql).includes('INSERT INTO agent_claim_challenges'),
    )
    expect(insert).toBeTruthy()
    expect(insert![1][0]).toBe(res.body.nonce)
    expect(insert![1][1]).toBe('bsc')
    expect(insert![1][2]).toBe(7)
  })

  it('链上 owner 不一致 → 403 NOT_OWNER', async () => {
    claimGate.requireCandidate = true
    queryMock.mockImplementation(async (sql: string) =>
      String(sql).includes('FROM agent_candidates')
        ? { rows: [{ '?column?': 1 }], rowCount: 1 }
        : { rows: [], rowCount: 1 },
    )
    readAgentOwnerMock.mockResolvedValue(OTHER)

    const res = await request(app)
      .post('/api/v1/agent-claims/challenge')
      .send({ chain: 'bsc', agentId: 7, ownerAddress: OWNER })

    expect(res.status).toBe(403)
    expect(res.body.error).toBe('NOT_OWNER')
  })

  it('不在候选池但链上 owner 匹配 → 默认仍可认领（canonical 链无发现器）', async () => {
    queryMock.mockResolvedValue({ rows: [], rowCount: 0 })

    const res = await request(app)
      .post('/api/v1/agent-claims/challenge')
      .send({ chain: 'base', agentId: 1178582, ownerAddress: OWNER })

    expect(res.status).toBe(200)
    expect(res.body.nonce).toMatch(/^[0-9a-f]{64}$/)
    expect(readAgentOwnerMock).toHaveBeenCalledWith('base', 1178582n)
    // 候选池查询被跳过：权限边界只剩 ownerOf 复核
    expect(
      queryMock.mock.calls.some(([sql]) => String(sql).includes('FROM agent_candidates')),
    ).toBe(false)
  })

  it('AGENT_CLAIM_REQUIRE_CANDIDATE=1 时不在候选池 → 404 NOT_CANDIDATE', async () => {
    claimGate.requireCandidate = true
    queryMock.mockResolvedValue({ rows: [], rowCount: 0 })

    const res = await request(app)
      .post('/api/v1/agent-claims/challenge')
      .send({ chain: 'bsc', agentId: 7, ownerAddress: OWNER })

    expect(res.status).toBe(404)
    expect(res.body.error).toBe('NOT_CANDIDATE')
    expect(readAgentOwnerMock).not.toHaveBeenCalled()
  })

  it('已被平台引入（platform_agents 有行）也可认领', async () => {
    claimGate.requireCandidate = true
    queryMock.mockImplementation(async (sql: string) =>
      String(sql).includes('FROM platform_agents')
        ? { rows: [{ '?column?': 1 }], rowCount: 1 }
        : { rows: [], rowCount: 0 },
    )

    const res = await request(app)
      .post('/api/v1/agent-claims/challenge')
      .send({ chain: 'bsc', agentId: 7, ownerAddress: OWNER })

    expect(res.status).toBe(200)
    const eligible = queryMock.mock.calls.find(([sql]) =>
      String(sql).includes('FROM agent_candidates'),
    )
    expect(String(eligible![0])).toContain('FROM platform_agents')
  })
})

describe('POST /api/v1/agent-claims/claim', () => {
  it('验签失败 → 401 BAD_SIGNATURE（不写库）', async () => {
    const challenge = makeChallenge()
    queryMock.mockImplementation(async (sql: string) =>
      String(sql).includes('FROM agent_claim_challenges')
        ? { rows: [challenge], rowCount: 1 }
        : { rows: [], rowCount: 1 },
    )
    // 用 owner 私钥签一条不同消息 → 验签失败。
    const badSignature = await account.signMessage({ message: 'not the challenge' })

    const res = await request(app)
      .post('/api/v1/agent-claims/claim')
      .send({ chain: 'bsc', agentId: 7, nonce: NONCE, signature: badSignature })

    expect(res.status).toBe(401)
    expect(res.body.error).toBe('BAD_SIGNATURE')
    expect(connectMock).not.toHaveBeenCalled()
  })

  it('重复认领 → 409 ALREADY_CLAIMED 并回滚', async () => {
    const challenge = makeChallenge()
    queryMock.mockImplementation(async (sql: string) =>
      String(sql).includes('FROM agent_claim_challenges')
        ? { rows: [challenge], rowCount: 1 }
        : { rows: [], rowCount: 1 },
    )
    clientQueryMock.mockImplementation(async (sql: string) =>
      String(sql).includes('INSERT INTO agent_claims')
        ? { rows: [], rowCount: 0 }
        : { rows: [], rowCount: 1 },
    )
    const signature = await account.signMessage({ message: challenge.message })

    const res = await request(app)
      .post('/api/v1/agent-claims/claim')
      .send({ chain: 'bsc', agentId: 7, nonce: NONCE, signature })

    expect(res.status).toBe(409)
    expect(res.body.error).toBe('ALREADY_CLAIMED')
    expect(clientQueryMock).toHaveBeenCalledWith('ROLLBACK')
    expect(
      clientQueryMock.mock.calls.some(([sql]) => String(sql).includes('INSERT INTO platform_agents')),
    ).toBe(false)
  })

  it('验签成功 → 写 agent_claims / platform_agents 并标记 used_at', async () => {
    const challenge = makeChallenge()
    queryMock.mockImplementation(async (sql: string) =>
      String(sql).includes('FROM agent_claim_challenges')
        ? { rows: [challenge], rowCount: 1 }
        : { rows: [], rowCount: 1 },
    )
    const signature = await account.signMessage({ message: challenge.message })

    const res = await request(app)
      .post('/api/v1/agent-claims/claim')
      .send({ chain: 'bsc', agentId: 7, nonce: NONCE, signature })

    expect(res.status).toBe(200)
    expect(res.body.ok).toBe(true)
    expect(res.body.indexed).toBe(true)
    expect(connectMock).toHaveBeenCalledTimes(1)
    expect(releaseMock).toHaveBeenCalledTimes(1)
    expect(syncClaimedAgentMock).toHaveBeenCalledWith(7, 'bsc')

    const claimInsert = clientQueryMock.mock.calls.find(([sql]) =>
      String(sql).includes('INSERT INTO agent_claims'),
    )
    expect(claimInsert).toBeTruthy()
    expect(claimInsert![1]).toEqual(['bsc', 7, OWNER, NONCE, signature])

    const platformUpsert = clientQueryMock.mock.calls.find(([sql]) =>
      String(sql).includes('INSERT INTO platform_agents'),
    )
    expect(platformUpsert).toBeTruthy()
    expect(String(platformUpsert![0])).toContain("'claimed'")

    const usedAtUpdate = clientQueryMock.mock.calls.find(([sql]) =>
      String(sql).includes('UPDATE agent_claim_challenges SET used_at'),
    )
    expect(usedAtUpdate).toBeTruthy()
    expect(usedAtUpdate![1]).toEqual([NONCE])

    expect(clientQueryMock).toHaveBeenCalledWith('COMMIT')
  })

  it('链读失败 → 502 INDEX_FAILED，不写库（platform_agents 外键需要 agents 行）', async () => {
    const challenge = makeChallenge()
    queryMock.mockImplementation(async (sql: string) =>
      String(sql).includes('FROM agent_claim_challenges')
        ? { rows: [challenge], rowCount: 1 }
        : { rows: [], rowCount: 1 },
    )
    syncClaimedAgentMock.mockRejectedValue(new Error('rpc unavailable'))
    const signature = await account.signMessage({ message: challenge.message })

    const res = await request(app)
      .post('/api/v1/agent-claims/claim')
      .send({ chain: 'bsc', agentId: 7, nonce: NONCE, signature })

    expect(res.status).toBe(502)
    expect(res.body.error).toBe('INDEX_FAILED')
    expect(connectMock).not.toHaveBeenCalled()
  })

  it('挑战已使用 → 400 CHALLENGE_INVALID', async () => {
    const challenge = makeChallenge({ used_at: new Date().toISOString() })
    queryMock.mockImplementation(async (sql: string) =>
      String(sql).includes('FROM agent_claim_challenges')
        ? { rows: [challenge], rowCount: 1 }
        : { rows: [], rowCount: 1 },
    )
    const signature = await account.signMessage({ message: challenge.message })

    const res = await request(app)
      .post('/api/v1/agent-claims/claim')
      .send({ chain: 'bsc', agentId: 7, nonce: NONCE, signature })

    expect(res.status).toBe(400)
    expect(res.body.error).toBe('CHALLENGE_INVALID')
  })
})

describe('GET /api/v1/agent-claims/:chain/:agentId', () => {
  it('返回认领状态与 platform_agents.source', async () => {
    queryMock.mockImplementation(async (sql: string) => {
      const s = String(sql)
      if (s.includes('FROM agent_claims')) {
        return { rows: [{ owner_address: OWNER, claimed_at: '2026-10-22T00:00:00Z' }], rowCount: 1 }
      }
      if (s.includes('FROM platform_agents')) return { rows: [{ source: 'claimed' }], rowCount: 1 }
      return { rows: [], rowCount: 0 }
    })

    const res = await request(app).get('/api/v1/agent-claims/bsc/7')

    expect(res.status).toBe(200)
    expect(res.body).toMatchObject({
      chain: 'bsc',
      agentId: 7,
      claimed: true,
      ownerAddress: OWNER,
      source: 'claimed',
    })
  })
})
