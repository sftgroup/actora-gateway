// ---------------------------------------------------------------------------
// Actora Gateway — 跨域契约（DomainPort）
// ---------------------------------------------------------------------------
// 边界规则见 docs/ownership.md：
//   R1 单写者：每张表只有一个 Owner 组，跨组写表一律拒绝。
//   R2 跨域读契约化：只能经 Owner 暴露的服务函数 / 只读 API，禁止跨域 JOIN 独占表。
//
// 本文件只定义接口与数据结构，不含业务逻辑：
//   · 读接口（tenants / agents）由 G1/G2 提供只读实现；
//   · 写接口（usage_logs 事件、配额扣费、回执、声誉提交）由对应 Owner 组实现，
//     消费方只依赖这里的类型，不直接写表。
// ---------------------------------------------------------------------------

/** pg Pool / PoolClient 的最小公共接口。 */
export interface SqlExecutor {
  query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }>
}

// ── 读模型 ────────────────────────────────────────────────────────────────

/** G1 独占：tenants。跨域只读视图。 */
export interface TenantView {
  id: string
  walletAddress: string
  status: string
  planId: string | null
  kind: string | null
  quotaDaily: number
  quotaUsed: number
  rateLimitRpm: number
  maxConcurrent: number
}

/** G2 独占：agents。跨域只读视图。 */
export interface AgentView {
  chain: string
  id: number
  owner: string
  name: string
  description: string | null
  category: string | null
  isActive: boolean
}

/** G1 → 全体：租户只读。 */
export interface TenantReadPort {
  findById(tenantId: string): Promise<TenantView | null>
  findByWallet(walletAddress: string): Promise<TenantView | null>
}

/** G2 → G3/G4/G5：Agent 只读。 */
export interface AgentReadPort {
  get(chain: string, agentId: number): Promise<AgentView | null>
  listByOwner(owner: string): Promise<AgentView[]>
}

// ── 写模型 ────────────────────────────────────────────────────────────────

/** G3 独占：usage_logs 只追加事件，不更新。 */
export interface UsageEvent {
  tenantId: string
  kind: string
  tokens: number
  agentId?: number
  chain?: string
  occurredAt?: Date
  metadata?: Record<string, unknown>
}

/** G3 → G4/G1：用量事件写入（append-only）。 */
export interface UsageEventPort {
  append(event: UsageEvent): Promise<void>
}

/** G4 独占：配额与扣费。 */
export interface QuotaCharge {
  tenantId: string
  units: number
  reason: string
  /** 幂等键：同一业务动作重复投递时只扣一次。 */
  idempotencyKey?: string
}

export interface QuotaCheckResult {
  allowed: boolean
  remaining?: number
}

export interface QuotaChargeResult {
  charged: boolean
  reference?: string
}

/** G4 → G1/G3：配额校验与扣费。 */
export interface QuotaPort {
  check(tenantId: string, units: number): Promise<QuotaCheckResult>
  charge(charge: QuotaCharge): Promise<QuotaChargeResult>
}

/** G5 独占：receipts。 */
export interface ReceiptDraft {
  tenantId: string
  agentId?: number
  chain?: string
  amount?: string
  payload: Record<string, unknown>
}

/** G4/G3 → G5：回执开具（G4 不直写 receipts）。 */
export interface ReceiptPort {
  issue(draft: ReceiptDraft): Promise<{ receiptId: string }>
}

/** G5 独占：reputation_*。 */
export interface ReputationSubmission {
  agentId: number
  chain: string
  score: number
  comment?: string
  sourceTenantId: string
}

/** G2 → G5：声誉提交。 */
export interface ReputationPort {
  submit(submission: ReputationSubmission): Promise<{ submissionId: string }>
}

// ── 同步端口（G2 → G4，钱路径） ───────────────────────────────────────────
// 钱路径不做副本、不加 HTTP 跳：副本滞后会导致「打款给旧地址 / 放行已撤销的
// 授权」。实现留在 Owner 组进程内，组合根在 index.ts 装配。

/** G2 → G4：按次/订阅收款地址；结构等价于 services/agent-payout.ts 的 AgentPayee。 */
export interface AgentPayee {
  payTo: string
  source: 'configured' | 'owner' | 'platform'
}

export interface AgentPayeePort {
  payee(agentId: number, chain: string): Promise<AgentPayee | null>
}

/** G2 → G4：agent 调用准入（钱路径前置判定）。 */
export interface AgentAccessPort {
  canAccess(subscriber: string, agentId: number, chain?: string): Promise<boolean>
  /** G3 → G2：解析「该用哪条链」并判定访问权；都不放行时返回首条候选链。 */
  resolve(subscriber: string, agentId: number, chain?: string): Promise<{ chain: string; granted: boolean }>
  /** G3 → G2：过滤候选 agent 到调用方可访问的子集（逐候选按所属链判定）。 */
  filterAccessible<T extends { id: number; owner?: string | null }>(
    subscriber: string,
    candidates: T[],
    chain?: string,
  ): Promise<T[]>
}

// ── 第二批同步端口（G3→G4 / G2→G4 / G3→G2） ──────────────────────────────
// 本批只消边、零行为变更（§3.1 / §7.1）：实现留在 Owner 组进程内，组合根在
// index.ts 装配；Lite 后缀类型为结构等价副本，shared/ 一律不 import services/。
// 契约只在 P3-2-0 改一次，2a～2e 不再改本文件（§7.4.1）。

// ── Lite 类型（结构等价副本，不引 services/） ──────────────────────────────

/** 402 报价：契约侧 chain 用 string（实现处按内部 ChainKey 收窄，同 1c 写法）。 */
export interface X402Quote {
  agentId: number
  chain: string
  chainId: number
  payTo: string
  asset: string
  decimals: number
  amount: bigint
  priceUsdCents: number
  priceVersion?: string
}

/** 按次 402 载荷的结构等价副本（services/agent-access-pay.ts 的 PerCallPayment）。 */
export interface PerCallPaymentLite {
  payTo: string
  priceWei: string
  token: string
  tokenSymbol: 'USDC'
  tokenDecimals: number
  priceUsdCents: number
  priceVersion?: string
  network?: string
}

/** A2A 访问判定结果的结构等价副本（services/agent-access-pay.ts 的 A2AAccessResult）。 */
export interface A2AAccessResultLite {
  allowed: boolean
  mode: 'subscription' | 'denied'
  amountWei: string
  insufficient?: boolean
  payment?: PerCallPaymentLite
  reason?: string
  spendCode?: string
}

/** agent 调用授权结果的结构等价副本（services/agent-authorization.ts 的 AgentCallAuthorization）。 */
export interface AgentCallAuthorizationLite {
  allowed: boolean
  chain: string
  status?: 402 | 403 | 409
  code?: string
  reason?: string
  payment?: PerCallPaymentLite
}

export type A2APaymentRail = 'x402' | 'sessionKey'

/** A2A 实际扣费明细的结构等价副本（services/a2a-events.ts 的 A2APaymentLogInfo）。 */
export interface A2APaymentLogEntry {
  payer: string
  agentId: number
  amountWei: string
  token?: string | null
  refId: string
  rail?: A2APaymentRail | null
  createdAt: string
}

/** 订阅报价单条的结构等价副本（services/x402-subscription.ts 的 SubscriptionAccept）。 */
export interface SubscriptionAcceptLite {
  asset: string
  token: string
  decimals: number
  amount: string
  amountDisplay: string
}

/** Keel gate 收款上下文的结构等价副本（services/keel-x402.ts 的 KeelAcceptContext）。 */
export interface KeelAcceptContextLite {
  payTo: string
  includeSolana: boolean
}

/** Keel gate 结算信息的结构等价副本（services/keel-x402.ts 的 KeelSettledInfo）。 */
export interface KeelSettledInfoLite {
  chain: string
  txHash: string
  payer: string
  amountWei: string
  payTo: string
}

/**
 * Keel gate 结果的结构等价副本（services/keel-x402.ts 的 KeelGateOutcome）。
 * 不引 @keelcodes/x402-gate：pass/challenge 两分支按其 GateResult 形状展开；
 * 消费方（routes/agent-call.ts）本就单点 `as` 断言 challenge 分支，结构一致即可。
 */
export type KeelGateOutcomeLite =
  | { action: 'pass'; headers?: Record<string, string>; payee?: KeelAcceptContextLite; settled?: KeelSettledInfoLite }
  | { action: 'challenge'; status: number; headers: Record<string, string>; body: unknown; payee?: KeelAcceptContextLite; settled?: KeelSettledInfoLite }
  | { action: 'quota_exhausted'; remaining: number }
  | { action: 'daily_limit'; used: number; limit: number }
  | { action: 'rate_limited'; retryAfter: number }
  | { action: 'payee_not_configured' }
  | { action: 'payee_not_ready'; payTo: string; status: string | null }
  | { action: 'payee_unavailable' }

// ── 端口 ──────────────────────────────────────────────────────────────────

/** G3 → G4：平台 LLM 用量记账（fire-and-forget，调用方保留 void/.catch(()=>{})）。 */
export interface TokenBillingPort {
  billPlatformTokens(tenantId: string, tokens: number): Promise<void>
}

/** G3 → G4：租户日/月配额判定。 */
export interface TenantQuotaPort {
  check(
    tenantId: string,
    limits: { quotaDaily: number; quotaMonthly: number },
  ): Promise<{ limitType: 'daily_quota' | 'monthly_quota'; limit: number; used: number } | null>
}

/** G3/G2 → G4：平台发放的有效调用权（30s 缓存与 clearEntitlementCache 留在实现侧）。 */
export interface EntitlementPort {
  hasActive(subject: string, agentId: number, chain?: string): Promise<boolean>
  /** refId 存在时走幂等台账（键 = refId），同一 refId 重放只扣一次；DB 错误向调用方抛出。 */
  consume(subject: string, agentId: number, chain?: string, refId?: string): Promise<boolean>
}

/** G3 → G4：A2A 按次付费审计日志按任务 ref 加载。 */
export interface A2APaymentLogPort {
  loadPayments(taskId: number): Promise<A2APaymentLogEntry[]>
}

/** G3 → G4：A2A 委派访问编排（resolvePayer 返回裁剪为 { payer, allowed, reason }）。 */
export interface DelegationAccessPort {
  resolvePayer(
    client: string,
    agentId: number,
    refId: string,
  ): Promise<{ payer: string; allowed: boolean; reason?: string }>
  assertTopLevel(client: string, agentId: number, taskId: number): Promise<void>
}

/**
 * G3 → G4：Keel 托管 x402 gate。
 * req 用 unknown，由实现处单点断言为 Request，避免把 express 类型带进契约层。
 */
export interface KeelGatePort {
  authorize(req: unknown, quote: X402Quote, resourceUrl: string): Promise<KeelGateOutcomeLite | null>
}

/** G2 → G4：A2A 委派访问边界（拥有/订阅 → 放行；未订阅 → 402 付款要求）。 */
export interface AgentPayGatePort {
  canAccessOrPay(
    subscriber: string,
    agentId: number,
    opts?: { refId?: string; chain?: string },
  ): Promise<A2AAccessResultLite>
}

/** G2 → G4：首次访问自动发放免费额度。 */
export interface FreeQuotaPort {
  tryAutoGrant(subject: string, agentId: number, chain: string): Promise<boolean>
}

/** G2 → G4：订阅访问判定（内部用 accessComposer，30s 缓存与失败不缓存留在实现侧）。 */
export interface PaymentAccessPort {
  resolveAccess(subscriber: string, agentId: number, chain: string): Promise<boolean>
}

/** G2 → G4：收款方 listing 金额同步。 */
export interface TenantPayeePort {
  syncListingAmount(ownerWallet: string): Promise<void>
}

/** G2 → G4：订阅预付款报价（按美元美分折算各资产最小单位）。 */
export interface SubscriptionQuotePort {
  accepts(chain: string, cents: number | null): Promise<SubscriptionAcceptLite[]>
}

/** G3 → G2：统一的「能否调用该 agent」判定，给出 402/403/409 响应要素。 */
export interface AgentAuthorizationPort {
  authorize(
    subject: string,
    agentId: number,
    opts?: { allowPay?: boolean; chain?: string; refId?: string },
  ): Promise<AgentCallAuthorizationLite>
}

// ── 第三批同步端口（G5 / G2 / G4 跨域，§7.8.1） ────────────────────────────
// 只定义接口与结构等价副本，零行为变更：实现留在 Owner 组进程内，由 3a～3c 在
// index.ts 装配。shared/ 一律不 import services/viem/stripe；ChainKey→string、
// Address[]→string[]、StripeEvent→StripeEventLike；status/rail/purpose/state 用字面量联合。
// 不删 1c 遗留 ReceiptPort/ReputationPort/UsageEventPort（命名区分见 0f2c488）。

/** 回执结构等价副本（services/receipts.ts 的 Receipt）。 */
export interface ReceiptLite {
  receiptId: string
  chain: string
  agentId: number
  kind: 'run' | 'task' | 'a2a'
  subject: string
  rail: 'none' | 'owner' | 'entitlement' | 'subscription' | 'per_call'
  reference: string
  amountWei: string
  payTo: string
  status: 'ok' | 'error'
  requestHash: string
  responseHash: string
  latencyMs: number | null
  meta: Record<string, unknown>
  issuer: string
  signature: string
  issuedAt: string
  signed: boolean
}

/** `/agent/runs` 回执入参（services/receipts.ts 的 RunReceiptInput）。 */
export interface RunReceiptLike {
  chain: string
  agentId: number
  subject: string
  status?: 'ok' | 'error'
  latencyMs?: number | null
  idempotencyKey?: string
  meta?: Record<string, unknown>
}

/** A2A 任务回执入参（services/receipts.ts 的 A2ATaskReceiptInput）。 */
export interface A2ATaskReceiptLike {
  chain?: string
  agentId: number
  subject: string
  status?: 'ok' | 'error'
  latencyMs?: number | null
  taskId?: number
  meta?: Record<string, unknown>
}

/** 链上声誉（Oracle）结构等价副本（services/reputation-chain.ts 的 OracleReputation）。 */
export interface OracleReputationLite {
  weight: bigint
  settledCount: bigint
}

/** canonical 汇总结构等价副本（services/reputation-chain.ts 的 CanonicalSummary）。 */
export interface CanonicalSummaryLite {
  count: number
  value: bigint
  valueDecimals: number
}

/** canonical 单条反馈结构等价副本（services/reputation-chain.ts 的 CanonicalFeedback）。 */
export interface CanonicalFeedbackLite {
  value: bigint
  valueDecimals: number
  tag1: string
  tag2: string
  isRevoked: boolean
}

/** Agent 声誉聚合结构等价副本（services/reputation-buckets.ts 的 AgentReputation）。 */
export interface AgentReputationLite {
  receiptCount: number
  okCount: number
  errorCount: number
  settlementCount: number
  feedbackCount: number
  chain: string
  agentId: number
  state: 'verified' | 'limited' | 'unobserved'
  observationCount: number
  successRate: number | null
  avgLatencyMs: number | null
  lastActivityAt: string | null
  computedAt: string | null
}

/** Stripe 事件结构等价副本（services/stripe.ts 的 StripeEvent；object 以 unknown 收口）。 */
export interface StripeEventLike {
  id: string
  type: string
  object: Record<string, unknown>
}

/** 租户告警事件名（services/user-alerts.ts 的 UserAlertEvent）。 */
export type TenantAlertEventLite = 'order.grant_failed' | 'x402.commit_failed' | 'x402.loop_detected'

/** 用量事件入参结构等价副本（services/usage.ts 的 RecordUsageParams）。 */
export interface RecordUsageLike {
  tenantId: string
  keySource: string
  model?: string
  tokensPrompt?: number
  tokensCompletion?: number
  tokensTotal?: number
  toolCalls?: number
  agentId?: string | number | null
  platformKeyId?: string | null
  tenantKeyId?: string | null
  idempotencyKey?: string
}

/** 领取码创建入参结构等价副本（services/claim-codes.ts 的 CreateClaimInput）。 */
export interface CreateClaimLike {
  tenantId: string
  email: string
  purpose: 'tenant-plan' | 'agent-subscription' | 'pack'
  sessionId?: string | null
  agentId?: number | null
  chain?: string | null
}

/** 领取结果结构等价副本（services/claim-codes.ts 的 ConsumedClaim）。 */
export interface ConsumedClaimLike {
  tenantId: string
  address: string
  email: string
  purpose: 'tenant-plan' | 'agent-subscription' | 'pack'
  agentId: number | null
  chain: string | null
  apiKey: string
}

/** 结算记录结构等价副本（services/payment-settlements.ts 的 SettlementRecord）。 */
export interface SettlementLike {
  reference: string
  chainId: number
  chain: string
  payer: string
  amountWei: string
  asset: string
  method?: string
  metadata?: Record<string, unknown>
  settledAt: string
  jobId?: string
  milestoneId?: number
}

/** 绑定套餐结果结构等价副本（services/payments-bridge.ts 的 bindTenantPlan 返回值）。 */
export interface BindTenantPlanResultLite {
  tenantId: string
  planSlug: string
  quotaDaily: string
}

/** G5 → 消费方：执行回执签发（run / a2a）。 */
export interface ReceiptsIssuePort {
  issueRunReceipt(input: RunReceiptLike): Promise<ReceiptLite | null>
  issueA2ATaskReceipt(input: A2ATaskReceiptLike): Promise<ReceiptLite | null>
}

/** G5 → 消费方：链上声誉只读（Oracle + canonical ReputationRegistry）。 */
export interface ReputationChainPort {
  readOracleReputation(chain: string, agentId: number): Promise<OracleReputationLite | null>
  oracleAddressFor(chain: string): string
  reputationAddressFor(chain: string): string
  readCanonicalClients(chain: string, agentId: number): Promise<string[]>
  readCanonicalFeedback(
    chain: string,
    agentId: number,
    clientAddress: string,
    feedbackIndex: number,
  ): Promise<CanonicalFeedbackLite | null>
  readCanonicalLastIndex(chain: string, agentId: number, clientAddress: string): Promise<number>
  readCanonicalSummary(
    chain: string,
    agentId: number,
    clientAddresses: string[],
    tag1?: string,
    tag2?: string,
  ): Promise<CanonicalSummaryLite | null>
}

/** G5 → 消费方：webhook 事件分发（返回入队数）。 */
export interface WebhookDispatchPort {
  dispatchEvent(
    event: string,
    payload: Record<string, unknown>,
    options?: { owner?: string },
  ): Promise<number>
}

/** G5 → 消费方：Agent 声誉聚合只读。 */
export interface AgentReputationPort {
  getAgentReputation(chain: string, agentId: number): Promise<AgentReputationLite>
  /** 键 `${chain}:${agentId}`，原样保留。 */
  listAgentReputations(
    items: Array<{ chain: string; agentId: number }>,
  ): Promise<Map<string, AgentReputationLite>>
}

/** G4 → 消费方：Stripe 法币事件处理。 */
export interface FiatWebhookPort {
  handleStripeEvent(event: StripeEventLike): Promise<void>
}

/** G5 → 消费方：租户告警通知（dedupeKey 缺省为事件名，留在实现侧）。 */
export interface TenantAlertsPort {
  notifyTenant(
    tenantId: string | null | undefined,
    event: TenantAlertEventLite,
    payload: Record<string, unknown>,
    dedupeKey?: string,
  ): Promise<void>
}

/** G2 → 消费方：订阅访问判定（30s 缓存与失败不缓存留在实现侧）。 */
export interface SubscriptionAccessPort {
  hasSubscriptionAccess(subscriber: string, agentId: number, chain?: string): Promise<boolean>
}

/** G4/G5 → G2：领取码创建与领取（进程内实现或 /internal/v1/claim-codes 远程契约）。 */
export interface ClaimCodesPort {
  createClaim(input: CreateClaimLike): Promise<{ code: string; claimUrl: string }>
  consumeBySession(sessionId: string): Promise<ConsumedClaimLike | null>
  consumeByCode(code: string): Promise<ConsumedClaimLike | null>
}

/** G4 → 消费方：按支付 ref 绑定租户套餐。 */
export interface PaymentsBridgePort {
  bindTenantPlan(input: {
    subscriber: string
    planId: string
    reference: string
  }): Promise<BindTenantPlanResultLite>
}

/** G4 → 消费方：按支付 ref 读取结算记录。 */
export interface PaymentSettlementsPort {
  getSettlement(reference: string): Promise<SettlementLike | null>
}

/** G3 → 消费方：用量事件写入（fire-and-forget，返回 void）。 */
export interface UsageRecordPort {
  recordUsage(p: RecordUsageLike): void
}

/** G2 → 消费方：owner 是否配置了默认 LLM key。 */
export interface AgentOwnerLlmPort {
  hasDefaultLlmKey(owner: string | null | undefined): Promise<boolean>
}

// ── 聚合 ──────────────────────────────────────────────────────────────────

/**
 * 各域可注入的完整端口集合。
 * 只读端口可由 `createPgReadPorts` 直接提供；写端口必须由 Owner 组实现后注入。
 */
export interface DomainPorts {
  tenants: TenantReadPort
  agents: AgentReadPort
  usage: UsageEventPort
  quota: QuotaPort
  receipts: ReceiptPort
  reputation: ReputationPort
}
