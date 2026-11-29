// ---------------------------------------------------------------------------
// Actora — 契约版本登记表（P5-3 草案）
// ---------------------------------------------------------------------------
// 单一事实源：本文件是「端点粒度」的契约版本登记；
// docs/CONTRACT_VERSION_REGISTRY.md 的表格必须与本文件逐行对应。
//
// 口径（2026-11-27，P5-3 草案，含 U1 / U2(G3+G5) / G2 / G1 会签订正）：
//   · 契约版本号统一锚点 = U3_CONTRACT_VERSION = '2026-11-23'（双向对账）；
//     端点形状（入参 / 返回 / 失败码）变更时递增，消费方先新后旧 fallback。
//   · provider 双版本载体（G1 裁定）：双路径为 REST 主载体、module-endpoint 内生于 fn、
//     expand-contract 用于 DB 写；X-Contract-Version 仅作版本戳 / 灰度观测 / 对账，不强制分流。
//   · 兼容窗口：≥14 天且跨 ≥2 个发布窗口；版本 / 窗口义务仅对 scope='cross-unit' 强制。
//   · 登记粒度：端点粒度（非模块粒度）。
//   · 覆盖集合 = 注册表 55 条（/internal/v1）+ 3 个模块级端点（不在注册表内，
//     但为 U3 准入关键路径）。
//   · 58 条按 id 计；按 (method, path) 去重为 57 个唯一端点——paymentsSubscriptionAccess
//     是 moduleSubscriptionAccess 的别名（同 POST /internal/v1/subscription-access）。
//   · scope：cross-unit 42（版本/窗口强制）+ intra-unit 14（单元内/进程内）+ planned 2（登记未实现）。
// 状态：draft = 草案（待各消费 / 提供组会签）；signed = 已会签；frozen = 冻结。
// ---------------------------------------------------------------------------

import {
  INTERNAL_ENDPOINTS,
  type InternalEndpointSpec,
  type InternalOwner,
} from './internal-endpoints'

/** 契约版本号：与 entries/u3-http-clients/contracts.ts 的 U3_CONTRACT_VERSION 对齐。 */
export const CONTRACT_VERSION = '2026-11-23'

/** 兼容窗口最小时长（天）。 */
export const CONTRACT_COMPAT_WINDOW_DAYS = 14

/** 兼容窗口最少跨发布窗口数。 */
export const CONTRACT_COMPAT_MIN_RELEASE_WINDOWS = 2

export type ContractStatus = 'draft' | 'signed' | 'frozen'

/** 消费单元；U0 = 壳层边缘代理（如 tenant/* 转发 U1）；G2/G3/G4/G5 = P6 拆分后的独立进程单元。 */
export type ConsumerUnit = 'U1' | 'U2' | 'U3' | 'U0' | 'G2' | 'G3' | 'G4' | 'G5'

/**
 * 兼容策略：
 *  · 'module-endpoint' — 模块级端点 / 经模块端点提供的逐函数目标（`{ fn, args } →
 *                        { ok, data }` 信封），provider 按 fn 路由，版本随 CONTRACT_VERSION；
 *  · 'dual-path'       — 注册表端点，provider 保留 vN / vN-1 双路径；
 *  · 'expand-contract' — 涉及 DB schema 或状态化流程的端点，按 expand-contract 分阶段。
 */
export type CompatStrategy = 'module-endpoint' | 'dual-path' | 'expand-contract'

/**
 * 契约范围（G1 会签建议）：
 *  · 'cross-unit' — 跨单元消费（版本 / 窗口义务强制）；
 *  · 'intra-unit' — 单元内 / 进程内（无远端消费方，版本仅登记备查）；
 *  · 'planned'    — 登记未实现（无 /internal/v1 路由，窗口义务待实现时生效）。
 */
export type ContractScope = 'cross-unit' | 'intra-unit' | 'planned'

/** 模块级端点信封不变量（G3 / U1 会签订正：成功体含可容忍附加字段）。 */
export interface ModuleEnvelope {
  /** 成功体字段全集。 */
  successFields: readonly string[]
  /** 可容忍附加字段（消费方须容忍多余字段）。 */
  additiveFields: readonly string[]
  /** 失败码集合（不含 403；无权限以 200 + data 表达）。 */
  failureCodes: readonly number[]
  /** 禁止以 403 表达「无权限」。 */
  no403: true
}

export interface EndpointContract {
  /** 端点 id：注册表条目沿用 INTERNAL_ENDPOINTS 的 id；模块级端点用 module* 前缀。 */
  id: string
  /** 'registry' = 注册表 55 条之一；'module' = 3 个模块级端点之一。 */
  kind: 'registry' | 'module'
  method: string
  path: string
  /** 提供方（注册表以 servedBy 优先，缺失时取 owner）。 */
  provider: InternalOwner
  /** 已确证跨单元消费单元；单元内 / 登记未实现为 []（G5 会签：避免 null 误读）。 */
  consumers: readonly ConsumerUnit[] | null
  /** scope==='planned' 时为 true：窗口义务待实现 / 首个消费方确认时生效。 */
  consumerTBD: boolean
  /** 范围：cross-unit（版本/窗口强制）| intra-unit（单元内/进程内）| planned（登记未实现）。 */
  scope: ContractScope
  version: string
  status: ContractStatus
  compatStrategy: CompatStrategy
  compatWindowDays: number
  /** 端点特有业务错误码（通用码另计）；迁移自 INTERNAL_ENDPOINTS，供「失败码零变化」核验。 */
  errorCodes: readonly string[]
  /** 同 (method, path) 的别名指向（物理去重；被指向者为主登记）。 */
  aliasOf?: string
  /** 最近一次消费/提供方在机检中核对的 rev；null = 未登记。 */
  lastVerifiedRev: string | null
  /** 仅模块级端点：信封与失败码不变量。 */
  moduleEnvelope?: ModuleEnvelope
}

const MODULE_ENVELOPE: ModuleEnvelope = Object.freeze({
  successFields: ['ok', 'data', 'error', 'etag', 'updatedAt'],
  additiveFields: ['error', 'etag', 'updatedAt'],
  failureCodes: [400, 401, 404, 503],
  no403: true,
})

/**
 * 已确证消费关系（来源可核验）：
 *  · U3 16 条远端 + 1 条直连：entries/u3-http-clients/contracts.ts 的 U3_ENDPOINTS
 *    + CONVERSATION_RUN_PATH；
 *  · tenant/* 6 条：U0 routes/tenant.ts 经 callU1Tenant 转发 U1（P4-1/P4-2）；
 *  · P6-1c 6 条：G2↔G4 拆分远程契约（agent-payee 由 G4 消费；G4 提供的 5 条由 G2 消费）。
 * 其余端点消费方在草案阶段留空（null → consumerTBD），由各消费组会签补全。
 */
const KNOWN_CONSUMERS: Readonly<Record<string, readonly ConsumerUnit[]>> = Object.freeze({
  identityListOwned: ['U3'],
  identityResolveAccess: ['U3'],
  identityIsFree: ['U3'],
  runtimeResolveLlm: ['U3'],
  runtimeDailyCap: ['U3'],
  runtimeOwnerKey: ['U3'],
  runtimeBillTokens: ['U3'],
  runtimeUsage: ['U3'],
  paymentsSubscriptionAccess: ['U3'],
  paymentsQuotaLimits: ['U3'],
  paymentsQuotaCheck: ['U3'],
  paymentsAccessOrPay: ['U3'],
  paymentsX402Quote: ['U3'],
  paymentsX402Settle: ['U3'],
  paymentsKeelAuthorize: ['U3'],
  trustX402Receipt: ['U3'],
  runtimeConversation: ['U3'],
  tenantCredits: ['U0'],
  tenantX402Payee: ['U0'],
  tenantX402SettlementQuota: ['U0'],
  tenantX402PayeeChallenge: ['U0'],
  tenantX402PayeeRegister: ['U0'],
  tenantX402PayeeRevoke: ['U0'],
  // P6-1b（2026-11-29）：领取码远程契约。create 由 U1（fiat 路由）与 U2（fiat-webhook）消费；
  // consume-session / consume-code 仅 U1（routes/claims.ts）消费。
  claimCodesCreate: ['U1', 'U2'],
  claimCodesConsumeSession: ['U1'],
  claimCodesConsumeCode: ['U1'],
  // P6-1c（2026-11-29）：G2↔G4 拆分远程契约。agentPayee 由 G2 提供、G4 消费；
  // 其余 5 条由 G4 提供、G2 消费。
  agentPayee: ['G4'],
  tenantPayeeSync: ['G2'],
  subscriptionQuoteAccepts: ['G2'],
  entitlements: ['G2'],
  freeQuotaGrant: ['G2'],
  paymentAccessResolve: ['G2'],
  // P6-2a（2026-11-29）：U2 拆分契约补齐。G3 钱路径消费 agent-authorization / pay.* /
  // reputation.oracle-read；G5 消费 pay.bind-tenant-plan / pay.settlement-get。
  agentAuthorization: ['G3'],
  payA2aPaymentLog: ['G3'],
  payA2aDelegationAccess: ['G3'],
  payEntitlementConsume: ['G3'],
  reputationOracleRead: ['G3'],
  payBindTenantPlan: ['G5'],
  paySettlementGet: ['G5'],
})

/**
 * 兼容策略按 id 覆写（U1 会签必改①：禁止对 39 条一律 dual-path）。
 * 未命中者默认 'dual-path'。
 */
const COMPAT_STRATEGY_OVERRIDES: Readonly<Record<string, CompatStrategy>> = Object.freeze({
  // 经模块级端点提供服务（逐函数目标路径仍在注册表）
  identityListOwned: 'module-endpoint',
  identityResolveAccess: 'module-endpoint',
  identityIsFree: 'module-endpoint',
  paymentsSubscriptionAccess: 'module-endpoint',
  // DB 写 / 状态化挑战-确认流程（G1 定稿前置②：写同一张表 → 同策略）
  paymentsX402Settle: 'expand-contract',
  trustX402Receipt: 'expand-contract', // 与 receiptsIssue 同写 receipts 表
  receiptsIssue: 'expand-contract',
  runtimeBillTokens: 'expand-contract', // 与 creditsConsumeOverflow 同写额度
  creditsConsumeOverflow: 'expand-contract',
  tenantX402PayeeChallenge: 'expand-contract',
  tenantX402PayeeRegister: 'expand-contract',
  tenantX402PayeeRevoke: 'expand-contract',
  // P6-2a：DB 写端点（套餐绑定复位额度 / 权益消耗台账同事务）
  payBindTenantPlan: 'expand-contract',
  payEntitlementConsume: 'expand-contract',
})

/** 同 (method,path) 别名（U1 会签必改②：物理去重 41）。 */
const ALIAS_OF: Readonly<Record<string, string>> = Object.freeze({
  paymentsSubscriptionAccess: 'moduleSubscriptionAccess',
})

/**
 * 单元内 / 进程内端点（无远端消费方；G1 会签 item 3 + G5 会签澄清）。
 * 版本仅登记备查，窗口义务不强制。
 */
const INTRA_UNIT_IDS: ReadonlySet<string> = new Set([
  'paymentsQuotaUsage',
  'paymentsX402Challenge',
  'paymentsX402PaymentTx',
  'paymentsKeelSupports',
  'paymentsKeelAccepts',
  'creditsConsumeOverflow',
  'creditsMonthlyLimit',
  'receiptsIssue',
  'receiptsGet',
  'receiptsList',
  'receiptsSign',
  'reputationOracle',
  'reputationSummary',
  'reputationClients',
])

/** 登记未实现端点（无 /internal/v1 路由；按 P5-0b 同口径）。 */
const PLANNED_IDS: ReadonlySet<string> = new Set(['adminPartners', 'adminRuns'])

/** 3 个模块级端点（不在注册表 55 条内，U3 准入关键路径；信封零变化）。 */
const MODULE_ENDPOINT_CONTRACTS: readonly EndpointContract[] = Object.freeze([
  {
    id: 'moduleAgentAccess',
    kind: 'module',
    method: 'POST',
    path: '/internal/v1/agent-access',
    provider: 'G2',
    consumers: ['U3'],
    consumerTBD: false,
    scope: 'cross-unit',
    version: CONTRACT_VERSION,
    status: 'signed',
    compatStrategy: 'module-endpoint',
    compatWindowDays: CONTRACT_COMPAT_WINDOW_DAYS,
    errorCodes: [],
    lastVerifiedRev: null,
    moduleEnvelope: MODULE_ENVELOPE,
  },
  {
    id: 'moduleSubscriptionAccess',
    kind: 'module',
    method: 'POST',
    path: '/internal/v1/subscription-access',
    provider: 'G2',
    consumers: ['U3'],
    consumerTBD: false,
    scope: 'cross-unit',
    version: CONTRACT_VERSION,
    status: 'signed',
    compatStrategy: 'module-endpoint',
    compatWindowDays: CONTRACT_COMPAT_WINDOW_DAYS,
    errorCodes: [],
    lastVerifiedRev: null,
    moduleEnvelope: MODULE_ENVELOPE,
  },
  {
    id: 'moduleFreeAgent',
    kind: 'module',
    method: 'POST',
    path: '/internal/v1/free-agent',
    provider: 'G2',
    consumers: ['U3'],
    consumerTBD: false,
    scope: 'cross-unit',
    version: CONTRACT_VERSION,
    status: 'signed',
    compatStrategy: 'module-endpoint',
    compatWindowDays: CONTRACT_COMPAT_WINDOW_DAYS,
    errorCodes: [],
    lastVerifiedRev: null,
    moduleEnvelope: MODULE_ENVELOPE,
  },
])

function toRegistryContract(spec: InternalEndpointSpec): EndpointContract {
  const scope: ContractScope = PLANNED_IDS.has(spec.id)
    ? 'planned'
    : INTRA_UNIT_IDS.has(spec.id)
      ? 'intra-unit'
      : 'cross-unit'
  const known = Object.prototype.hasOwnProperty.call(KNOWN_CONSUMERS, spec.id)
  const alias = ALIAS_OF[spec.id]
  return {
    id: spec.id,
    kind: 'registry',
    method: spec.method,
    path: spec.path,
    provider: spec.servedBy ?? spec.owner,
    consumers: known ? KNOWN_CONSUMERS[spec.id] : [],
    consumerTBD: scope === 'planned',
    scope,
    version: CONTRACT_VERSION,
    status: 'signed',
    compatStrategy: COMPAT_STRATEGY_OVERRIDES[spec.id] ?? 'dual-path',
    compatWindowDays: CONTRACT_COMPAT_WINDOW_DAYS,
    errorCodes: [...(spec.errorCodes ?? [])],
    ...(alias ? { aliasOf: alias } : {}),
    lastVerifiedRev: null,
  }
}

/** 契约版本登记表（草案）：模块级端点 3 条 + 注册表 55 条，共 58 条。 */
export const CONTRACT_VERSION_REGISTRY: readonly EndpointContract[] = Object.freeze([
  ...MODULE_ENDPOINT_CONTRACTS,
  ...INTERNAL_ENDPOINTS.map(toRegistryContract),
])

/** 计数口径（测试与文档共用，勿另写数字）。 */
export const CONTRACT_VERSION_REGISTRY_COUNT = Object.freeze({
  module: MODULE_ENDPOINT_CONTRACTS.length, // 3
  registry: INTERNAL_ENDPOINTS.length, // 55
  total: CONTRACT_VERSION_REGISTRY.length, // 58
})

/** 范围计数（G1 会签 item 3：版本/窗口仅对 cross-unit 强制）。 */
export const CONTRACT_SCOPE_COUNTS = Object.freeze({
  crossUnit: CONTRACT_VERSION_REGISTRY.filter((c) => c.scope === 'cross-unit').length, // 42
  intraUnit: CONTRACT_VERSION_REGISTRY.filter((c) => c.scope === 'intra-unit').length, // 14
  planned: CONTRACT_VERSION_REGISTRY.filter((c) => c.scope === 'planned').length, // 2
})

/** 物理唯一端点数：按 (method, path) 去重（别名合并后为 57）。 */
export const PHYSICAL_ENDPOINT_COUNT = new Set(
  CONTRACT_VERSION_REGISTRY.map((c) => `${c.method} ${c.path}`),
).size

const BY_ID = new Map(CONTRACT_VERSION_REGISTRY.map((c) => [c.id, c]))

export function getEndpointContract(id: string): Readonly<EndpointContract> {
  const contract = BY_ID.get(id)
  if (!contract) throw new Error(`[contract-versions] unknown endpoint id: ${id}`)
  return contract
}
