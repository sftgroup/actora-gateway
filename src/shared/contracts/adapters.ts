// ---------------------------------------------------------------------------
// Actora Gateway — DomainPort 最小适配器
// ---------------------------------------------------------------------------
// 仅提供跨域「只读」的最小实现（SELECT）。写端口属于各 Owner 组，必须由
// 对应域实现后通过 `createDomainPorts` 注入，这里不做任何业务逻辑。
// ---------------------------------------------------------------------------

import {
  type AgentReadPort,
  type AgentView,
  type DomainPorts,
  type SqlExecutor,
  type TenantReadPort,
  type TenantView,
} from './domain-ports'

export interface ReadPorts {
  tenants: TenantReadPort
  agents: AgentReadPort
}

export type WritePorts = Pick<DomainPorts, 'usage' | 'quota' | 'receipts' | 'reputation'>

const TENANT_COLUMNS = `id, wallet_address, status, plan_id, kind,
  quota_daily, quota_used, rate_limit_rpm, max_concurrent`

const AGENT_COLUMNS = `chain, id, owner, name, description, category, is_active`

function toTenantView(row: any): TenantView {
  return {
    id: String(row.id),
    walletAddress: String(row.wallet_address),
    status: String(row.status),
    planId: row.plan_id ?? null,
    kind: row.kind ?? null,
    quotaDaily: Number(row.quota_daily),
    quotaUsed: Number(row.quota_used),
    rateLimitRpm: Number(row.rate_limit_rpm),
    maxConcurrent: Number(row.max_concurrent),
  }
}

function toAgentView(row: any): AgentView {
  return {
    chain: String(row.chain),
    id: Number(row.id),
    owner: String(row.owner),
    name: String(row.name),
    description: row.description ?? null,
    category: row.category ?? null,
    isActive: Boolean(row.is_active),
  }
}

/** 只读端口的 PostgreSQL 实现；不写任何表。 */
export function createPgReadPorts(executor: SqlExecutor): ReadPorts {
  const tenants: TenantReadPort = {
    async findById(tenantId) {
      const { rows } = await executor.query(
        `SELECT ${TENANT_COLUMNS} FROM tenants WHERE id = $1 LIMIT 1`,
        [tenantId]
      )
      return rows[0] ? toTenantView(rows[0]) : null
    },
    async findByWallet(walletAddress) {
      const { rows } = await executor.query(
        `SELECT ${TENANT_COLUMNS} FROM tenants WHERE LOWER(wallet_address) = LOWER($1) LIMIT 1`,
        [walletAddress]
      )
      return rows[0] ? toTenantView(rows[0]) : null
    },
  }

  const agents: AgentReadPort = {
    async get(chain, agentId) {
      const { rows } = await executor.query(
        `SELECT ${AGENT_COLUMNS} FROM agents WHERE chain = $1 AND id = $2 LIMIT 1`,
        [chain, agentId]
      )
      return rows[0] ? toAgentView(rows[0]) : null
    },
    async listByOwner(owner) {
      const { rows } = await executor.query(
        `SELECT ${AGENT_COLUMNS} FROM agents WHERE LOWER(owner) = LOWER($1) ORDER BY id DESC`,
        [owner]
      )
      return rows.map(toAgentView)
    },
  }

  return { tenants, agents }
}

/** 组合只读端口与各 Owner 组提供的写端口。 */
export function createDomainPorts(read: ReadPorts, writes: WritePorts): DomainPorts {
  return {
    tenants: read.tenants,
    agents: read.agents,
    usage: writes.usage,
    quota: writes.quota,
    receipts: writes.receipts,
    reputation: writes.reputation,
  }
}
