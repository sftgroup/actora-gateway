// ---------------------------------------------------------------------------
// Actora — 内部端点注册表（/internal/v1）
// ---------------------------------------------------------------------------
// 单一事实源：docs/INTERNAL_API.md 的表格必须与这里一一对应。
// 55 个端点 = G2×9 / G3×6 / G4×31 / G5×9，覆盖 U3 跨域调用集合（G1–G5）、
// G5 回执 / 声誉内部契约、P4-1/P4-2 的 tenant 读/写端点、P6-1b 的 claim-codes 远程契约、
// P6-1c 的 G2↔G4 拆分远程契约（agent-payee + 5 条 G4 提供端口）、
// P6-2a 的 U2 拆分契约补齐（G-1~G-7：agent-authorization + 4 条 pay/* + entitlement-consume + reputation/oracle-read）。
// P5-0b（2026-11-27）：原登记但无真实 /internal/v1 路由的 4 条
// （adminFinance / adminDeposits / adminEntitlements / tenantKeelListings）已下架，
// 注册表由 43 条收敛为 39 条（G4 25→21）。
// **统一计数口径**：注册表 55 条；U3 使用其中 16 条远端端点
// （src/entries/u3-http-clients/contracts.ts 的 U3_ENDPOINTS）+ 1 条直连
// conversation-service（runtimeConversation 的 legacyPath `/runs`）。
// 测试 docs 与本文件必须保持同一口径（见 docs/INTERNAL_API.md §6）。
// 状态说明：
//   · path       = 冻结后的目标命名（本文件与文档使用）
//   · legacyPath = 当前实现路径（兼容期；迁移完成后删除）
// 状态 proposed = 名字仍可改；frozen = 已冻结，只允许兼容性扩展。
// ---------------------------------------------------------------------------

export const INTERNAL_API_PREFIX = '/internal/v1'

export type InternalOwner = 'G2' | 'G3' | 'G4' | 'G5'
export type InternalMethod = 'GET' | 'POST' | 'DELETE'
export type InternalStatus = 'proposed' | 'frozen'

/**
 * 写端点是否需要 Idempotency-Key；read-only = 无副作用，可安全重试；
 * derived = 幂等键由请求体稳定字段派生（规则见 docs/INTERNAL_API.md §4），不读 header；
 * none = 无幂等（不可安全重试，例如支付地址登记 / 撤销的挑战-确认流程）。
 */
export type InternalIdempotency = 'required' | 'read-only' | 'derived' | 'none'

export interface InternalEndpointSpec {
  /** 与 U3_ENDPOINTS 的 key 保持一致，便于契约对账 */
  id: string
  owner: InternalOwner
  method: InternalMethod
  /** 目标命名（本文件是命名权威） */
  path: `${typeof INTERNAL_API_PREFIX}/${string}`
  /** 当前实现路径；迁移完成后为 null */
  legacyPath: string | null
  status: InternalStatus
  timeoutMs: number
  idempotency: InternalIdempotency
  summary: string
  /** 端点特有的业务错误码；通用码（INTERNAL_* / DEPENDENCY_UNAVAILABLE / INTERNAL_TIMEOUT）不重复列。 */
  errorCodes?: string[]
  /** 实际提供方（与 owner 不同时标注，避免契约核对误判漏实现）。 */
  servedBy?: InternalOwner
}

const ALL: InternalEndpointSpec[] = [
  // ── G2 Agent 身份与市场 ──────────────────────────────────────────────────
  {
    id: 'identityListOwned',
    owner: 'G2',
    method: 'POST',
    path: '/internal/v1/agents/owned',
    // 旧 /api/v1/internal/u3/identity/agents/owned 已于 2026-11-26（P4-2）下线；U3 取 path。
    legacyPath: null,
    status: 'proposed',
    timeoutMs: 3000,
    idempotency: 'read-only',
    summary: '列出 owner 名下的 Agent（准入判定输入）',
  },
  {
    id: 'identityResolveAccess',
    owner: 'G2',
    method: 'POST',
    path: '/internal/v1/agents/access',
    // 旧 /api/v1/internal/u3/identity/agents/access 已于 2026-11-26（P4-2）下线；U3 取 path。
    legacyPath: null,
    status: 'proposed',
    timeoutMs: 3000,
    idempotency: 'read-only',
    summary: '单次调用的准入判定（订阅 / 权益 / 按次）',
  },
  {
    id: 'identityIsFree',
    owner: 'G2',
    method: 'POST',
    path: '/internal/v1/agents/free',
    // 旧 /api/v1/internal/u3/identity/agents/free 已于 2026-11-26（P4-2）下线；U3 取 path。
    legacyPath: null,
    status: 'proposed',
    timeoutMs: 3000,
    idempotency: 'read-only',
    summary: 'Agent 是否免费（计价分类）',
  },
  {
    id: 'adminPartners',
    owner: 'G2',
    method: 'GET',
    path: '/internal/v1/admin/partners',
    legacyPath: null,
    status: 'proposed',
    timeoutMs: 3000,
    idempotency: 'read-only',
    summary: '后台合作伙伴聚合（合作申请 + 集成方 + 套餐绑定；P4-0 只登记契约）',
    errorCodes: ['NOT_FOUND', 'DEPENDENCY_UNAVAILABLE', 'INTERNAL_TIMEOUT'],
  },
  // P6-1b（2026-11-29）：领取码远程契约。三种副作用均不可安全重试
  // （create 靠 sessionId 业务去重，consume 靠事务 FOR UPDATE 去重），故 idempotency 一律 none。
  {
    id: 'claimCodesCreate',
    owner: 'G2',
    method: 'POST',
    path: '/internal/v1/claim-codes',
    legacyPath: null,
    status: 'proposed',
    timeoutMs: 5000,
    idempotency: 'none',
    summary: '创建领取码（createClaim；同 sessionId 业务去重，已存在返回空 code）',
  },
  {
    id: 'claimCodesConsumeSession',
    owner: 'G2',
    method: 'POST',
    path: '/internal/v1/claim-codes/consume-session',
    legacyPath: null,
    status: 'proposed',
    timeoutMs: 3000,
    idempotency: 'none',
    summary: '按 Stripe session 核销领取码（consumeClaimBySession；事务 FOR UPDATE 去重，无行返回 null）',
  },
  {
    id: 'claimCodesConsumeCode',
    owner: 'G2',
    method: 'POST',
    path: '/internal/v1/claim-codes/consume-code',
    legacyPath: null,
    status: 'proposed',
    timeoutMs: 3000,
    idempotency: 'none',
    summary: '按领取码核销（consumeClaimByCode；事务 FOR UPDATE 去重，无行返回 null）',
  },
  // P6-1c（2026-11-29）：G2 收款地址远程契约（G4 消费，拆分后钱路径走远程）。
  // 只读：无配置返回 null，可安全重试。
  {
    id: 'agentPayee',
    owner: 'G2',
    method: 'POST',
    path: '/internal/v1/agent-payee/payee',
    legacyPath: null,
    status: 'proposed',
    timeoutMs: 5000,
    idempotency: 'read-only',
    summary: '按次/订阅收款地址解析（resolveAgentPayee；无配置返回 null）',
  },
  // P6-2a（2026-11-29）G-1：U2 拆分后 G3 钱路径前置换远程。判定 + 一次性写：
  // allowPay:true 内含 paygate，须带 refId；业务码 402/403/409 只写 data.status（HTTP 200）。
  {
    id: 'agentAuthorization',
    owner: 'G2',
    method: 'POST',
    path: '/internal/v1/agent-authorization',
    legacyPath: null,
    status: 'proposed',
    timeoutMs: 20000,
    idempotency: 'required',
    summary: 'P6-2 裁决远程化（2026-11-29）：统一判权（allowPay:true 须带 refId；402/403/409 写入 data.status，HTTP 200）',
  },

  // ── G3 AI 运行时与协作 ───────────────────────────────────────────────────
  {
    id: 'runtimeResolveLlm',
    owner: 'G3',
    method: 'POST',
    path: '/internal/v1/llm/resolve',
    // 旧 /api/v1/internal/u3/runtime/llm/resolve 已于 2026-11-26（P4-2）下线；U3 取 path（G3 会签残留补清）。
    legacyPath: null,
    status: 'proposed',
    timeoutMs: 10000,
    idempotency: 'read-only',
    summary: '解析 Agent 的 LLM 来源（平台 / BYOK / owner）',
  },
  {
    id: 'runtimeDailyCap',
    owner: 'G3',
    method: 'POST',
    path: '/internal/v1/llm/daily-cap',
    // 旧 /api/v1/internal/u3/runtime/llm/daily-cap 已于 2026-11-26（P4-2）下线；U3 取 path。
    legacyPath: null,
    status: 'proposed',
    timeoutMs: 3000,
    idempotency: 'read-only',
    summary: '平台 LLM 日上限检查（故障时放行）',
  },
  {
    id: 'runtimeOwnerKey',
    owner: 'G3',
    method: 'POST',
    path: '/internal/v1/llm/owner-key',
    legacyPath: null,
    status: 'proposed',
    timeoutMs: 3000,
    idempotency: 'read-only',
    summary: 'Agent owner 默认 BYOK 存在性 / 解析（只读，不写表）',
  },
  {
    id: 'runtimeBillTokens',
    owner: 'G4',
    method: 'POST',
    path: '/internal/v1/credits/bill',
    // 旧 /api/v1/internal/u3/runtime/tokens/bill 已于 2026-11-26（P4-2）下线；U3 取 path。
    legacyPath: null,
    status: 'proposed',
    timeoutMs: 5000,
    idempotency: 'required',
    summary: '平台 token 记账（token-credits.billPlatformTokens，归属 G4）',
  },
  {
    id: 'runtimeUsage',
    owner: 'G3',
    method: 'POST',
    path: '/internal/v1/usage/record',
    // 旧 /api/v1/internal/u3/runtime/usage 已于 2026-11-26（P4-2）下线；U3 取 path。
    legacyPath: null,
    status: 'proposed',
    timeoutMs: 3000,
    idempotency: 'required',
    summary: '用量事件追加（usage_logs 唯一写入口，只追加）',
  },
  {
    id: 'runtimeConversation',
    owner: 'G3',
    method: 'POST',
    path: '/internal/v1/conversation/runs',
    legacyPath: '/runs',
    status: 'proposed',
    timeoutMs: 65000,
    idempotency: 'required',
    summary: '对话流式执行（U3 直连 conversation-service，不经主站中转）',
  },
  {
    id: 'adminRuns',
    owner: 'G3',
    method: 'GET',
    path: '/internal/v1/admin/runs',
    legacyPath: null,
    status: 'proposed',
    timeoutMs: 3000,
    idempotency: 'read-only',
    summary: '后台运行记录聚合（listRuns / getRun；P4-0 只登记契约）',
    errorCodes: ['NOT_FOUND', 'DEPENDENCY_UNAVAILABLE', 'INTERNAL_TIMEOUT'],
  },

  // ── G4 支付与商业化 ──────────────────────────────────────────────────────
  // 实现：gateway/src/routes/internal-payments.ts（第一轮：HTTP 化，不含预授权）。
  // chain-config / chain-data-reader 不进本表：按 G1 约定移入 shared/chain 共享内核。
  {
    id: 'paymentsSubscriptionAccess',
    owner: 'G4',
    method: 'POST',
    // P5-0 对账订正（2026-11-27 G1 复核）：实际提供方为 G2 的模块级端点
    // /internal/v1/subscription-access（`{ fn, args }` 契约），原登记的
    // /internal/v1/payments/subscription-access 无对应路由（404）。
    path: '/internal/v1/subscription-access',
    // 旧 /api/v1/internal/u3/payments/subscription/access 已于 2026-11-26（P4-2）下线；U3 取 path。
    legacyPath: null,
    status: 'proposed',
    timeoutMs: 3000,
    idempotency: 'read-only',
    summary: '订阅态判定（可缓存，需权威结论）',
    servedBy: 'G2',
  },
  {
    id: 'paymentsQuotaLimits',
    owner: 'G4',
    method: 'POST',
    path: '/internal/v1/quota/limits',
    // 旧 /api/v1/internal/u3/payments/quota/limits 已于 2026-11-26（P4-2）下线；U3 取 path。
    legacyPath: null,
    status: 'proposed',
    timeoutMs: 3000,
    idempotency: 'read-only',
    summary: '租户额度上限读取（readTenantQuotaLimits）',
  },
  {
    id: 'paymentsQuotaCheck',
    owner: 'G4',
    method: 'POST',
    path: '/internal/v1/quota/check',
    // 旧 /api/v1/internal/u3/payments/quota/check 已于 2026-11-26（P4-2）下线；U3 取 path。
    legacyPath: null,
    status: 'proposed',
    timeoutMs: 3000,
    idempotency: 'read-only',
    summary: '租户额度检查（checkTenantQuota）',
  },
  {
    id: 'paymentsQuotaUsage',
    owner: 'G4',
    method: 'POST',
    path: '/internal/v1/quota/usage',
    legacyPath: null,
    status: 'proposed',
    timeoutMs: 3000,
    idempotency: 'read-only',
    summary: '租户已用额度读取（readQuotaUsage / readTenantUsage）',
  },
  {
    id: 'paymentsAccessOrPay',
    owner: 'G4',
    method: 'POST',
    path: '/internal/v1/pay/access-or-pay',
    // 旧 /api/v1/internal/u3/payments/access-or-pay 已于 2026-11-26（P4-2）下线；U3 取 path。
    legacyPath: null,
    status: 'proposed',
    timeoutMs: 10000,
    idempotency: 'read-only',
    summary: '订阅豁免或按次付款载荷（canAccessAgentOrPay，只判定不扣费）',
  },
  {
    id: 'paymentsX402Quote',
    owner: 'G4',
    method: 'POST',
    path: '/internal/v1/x402/quote',
    // 旧 /api/v1/internal/u3/payments/x402/quote 已于 2026-11-26（P4-2）下线；U3 取 path。
    legacyPath: null,
    status: 'proposed',
    timeoutMs: 10000,
    idempotency: 'read-only',
    summary: 'x402 报价（业务失败 200 + { ok:false, code }）',
  },
  {
    id: 'paymentsX402Challenge',
    owner: 'G4',
    method: 'POST',
    path: '/internal/v1/x402/challenge',
    legacyPath: null,
    status: 'proposed',
    timeoutMs: 3000,
    idempotency: 'read-only',
    summary: '组装 x402 v2 挑战（纯函数）',
  },
  {
    id: 'paymentsX402PaymentTx',
    owner: 'G4',
    method: 'POST',
    path: '/internal/v1/x402/payment-tx',
    legacyPath: null,
    status: 'proposed',
    timeoutMs: 3000,
    idempotency: 'read-only',
    summary: '从付款头解析 txHash（paymentTxFromHeaders，纯函数）',
  },
  {
    id: 'paymentsX402Settle',
    owner: 'G4',
    method: 'POST',
    path: '/internal/v1/x402/settle',
    // 旧 /api/v1/internal/u3/payments/x402/settle 已于 2026-11-26（P4-2）下线；U3 取 path。
    legacyPath: null,
    status: 'proposed',
    timeoutMs: 30000,
    idempotency: 'required',
    summary: 'x402 结算提交（慢调用 ≥30s，超时返回可重试错误码）',
  },
  {
    id: 'paymentsKeelSupports',
    owner: 'G4',
    method: 'POST',
    path: '/internal/v1/x402/keel-supports',
    legacyPath: null,
    status: 'proposed',
    timeoutMs: 3000,
    idempotency: 'read-only',
    summary: '报价是否走 Keel 托管轨（keelGateSupports，纯函数）',
  },
  {
    id: 'paymentsKeelAccepts',
    owner: 'G4',
    method: 'POST',
    path: '/internal/v1/x402/keel-accepts',
    legacyPath: null,
    status: 'proposed',
    timeoutMs: 3000,
    idempotency: 'read-only',
    summary: 'Keel 402 accept 列表（keelX402Accepts，纯函数）',
  },
  {
    id: 'paymentsKeelAuthorize',
    owner: 'G4',
    method: 'POST',
    path: '/internal/v1/x402/keel-authorize',
    // 旧 /api/v1/internal/u3/payments/x402/keel-authorize 已于 2026-11-26（P4-2）下线；U3 取 path。
    legacyPath: null,
    status: 'proposed',
    timeoutMs: 90000,
    idempotency: 'required',
    summary: 'Keel 付费调用授权（authorizeKeelAgentCall，内部 gate 预算 60s）',
  },
  {
    id: 'creditsConsumeOverflow',
    owner: 'G4',
    method: 'POST',
    path: '/internal/v1/credits/consume-overflow',
    legacyPath: null,
    status: 'proposed',
    timeoutMs: 5000,
    idempotency: 'required',
    summary: 'token 包溢出扣减（consumeTokenOverflow，返回实扣数量）',
  },
  {
    id: 'creditsMonthlyLimit',
    owner: 'G4',
    method: 'POST',
    path: '/internal/v1/credits/monthly-limit',
    legacyPath: null,
    status: 'proposed',
    timeoutMs: 3000,
    idempotency: 'read-only',
    summary: '租户自然月 token 额度（resolveMonthlyLimit）',
  },
  // P6-1c（2026-11-29）：G4 提供的 5 条拆分远程契约（G2 消费，拆分后跨单元走远程）。
  {
    id: 'tenantPayeeSync',
    owner: 'G4',
    method: 'POST',
    path: '/internal/v1/tenant-payee/sync-listing-amount',
    legacyPath: null,
    status: 'proposed',
    timeoutMs: 5000,
    idempotency: 'none',
    summary: '同步 Listing 金额到租户收款地址（syncTenantListingAmount）',
  },
  {
    id: 'subscriptionQuoteAccepts',
    owner: 'G4',
    method: 'POST',
    path: '/internal/v1/subscription-quote/accepts',
    legacyPath: null,
    status: 'proposed',
    timeoutMs: 5000,
    idempotency: 'read-only',
    summary: '订阅报价是否接受该链/金额（subscriptionAccepts）',
  },
  {
    id: 'entitlements',
    owner: 'G4',
    method: 'POST',
    path: '/internal/v1/entitlements',
    legacyPath: null,
    status: 'proposed',
    timeoutMs: 3000,
    idempotency: 'none',
    summary: '权益问答（hasActive 查有效 / consume 扣减，fn 分发）',
  },
  {
    id: 'freeQuotaGrant',
    owner: 'G4',
    method: 'POST',
    path: '/internal/v1/free-quota/grant',
    legacyPath: null,
    status: 'proposed',
    timeoutMs: 5000,
    idempotency: 'none',
    summary: '免费额度自动发放（tryAutoGrantFreeQuota）',
  },
  {
    id: 'paymentAccessResolve',
    owner: 'G4',
    method: 'POST',
    path: '/internal/v1/payment-access/resolve',
    legacyPath: null,
    status: 'proposed',
    timeoutMs: 3000,
    idempotency: 'read-only',
    summary: '订阅/按次支付访问解析（resolveAccess，返回是否放行）',
  },
  // P6-2a（2026-11-29）G-2~G-5/G-7：U2 拆分后 G3/G5 → G4 的跨进程契约补齐。
  {
    id: 'payA2aPaymentLog',
    owner: 'G4',
    method: 'POST',
    path: '/internal/v1/pay/a2a-payment-log',
    legacyPath: null,
    status: 'proposed',
    timeoutMs: 3000,
    idempotency: 'read-only',
    summary: 'A2A 按次扣费明细回读（loadPayments；DB/传输异常 fail-open 返回空数组 + warn）',
  },
  {
    id: 'payA2aDelegationAccess',
    owner: 'G4',
    method: 'POST',
    path: '/internal/v1/pay/a2a-delegation-access',
    legacyPath: null,
    status: 'proposed',
    timeoutMs: 10000,
    idempotency: 'read-only',
    summary: 'A2A 委派访问编排（op=resolve-payer | assert-top-level；拒绝 403 AGENT_ACCESS_DENIED 原样透传）',
    errorCodes: ['AGENT_ACCESS_DENIED'],
  },
  {
    id: 'payBindTenantPlan',
    owner: 'G4',
    method: 'POST',
    path: '/internal/v1/pay/bind-tenant-plan',
    legacyPath: null,
    status: 'proposed',
    timeoutMs: 5000,
    idempotency: 'required',
    summary: '套餐绑定到租户（bindTenantPlan；键 = bind-plan:<reference>，resetQuota 重复投递=白送配额）',
    errorCodes: ['NOT_FOUND', 'CONFLICT'],
  },
  {
    id: 'paySettlementGet',
    owner: 'G4',
    method: 'POST',
    path: '/internal/v1/pay/settlement-get',
    legacyPath: null,
    status: 'proposed',
    timeoutMs: 3000,
    idempotency: 'read-only',
    summary: '按 reference 读取结算单（getSettlement；未命中返回 200 + null，reference ≤100）',
  },
  {
    id: 'payEntitlementConsume',
    owner: 'G4',
    method: 'POST',
    path: '/internal/v1/pay/entitlement-consume',
    legacyPath: null,
    status: 'proposed',
    timeoutMs: 5000,
    idempotency: 'required',
    summary: '调用权消耗（consume；键 = refId/runId，台账与 used+1 同事务，重放只扣一次）',
  },

  // P5-0b（2026-11-27）：原登记的 4 条（adminFinance / adminDeposits /
  // adminEntitlements / tenantKeelListings）经核实均无真实 /internal/v1 路由：
  // admin 3 条实际由 U1 在 /api/v1/admin/* 自注册、U0 边缘代理；tenant/keel-
  // listings 无路由且无跨单元消费方。按「下架」处置，注册表 43→39（G4 25→21）。
  {
    id: 'tenantCredits',
    owner: 'G4',
    method: 'GET',
    path: '/internal/v1/tenant/credits',
    legacyPath: null,
    status: 'proposed',
    timeoutMs: 3000,
    idempotency: 'read-only',
    summary: '租户 token 余额读取（getCreditBalance；缺 tenantId→400 MISSING_TENANT_ID，异常→500 {error}）',
    errorCodes: ['MISSING_TENANT_ID', 'INTERNAL'],
  },
  {
    id: 'tenantX402Payee',
    owner: 'G4',
    method: 'GET',
    path: '/internal/v1/tenant/x402-payee',
    legacyPath: null,
    status: 'proposed',
    timeoutMs: 5000,
    idempotency: 'read-only',
    summary: '租户 x402 收款地址读取（getTenantPayee / resolveKeelPayee；未配置返回 200 空态，无 NOT_FOUND）',
    errorCodes: ['MISSING_TENANT_ID', 'INTERNAL'],
  },
  {
    id: 'tenantX402SettlementQuota',
    owner: 'G4',
    method: 'GET',
    path: '/internal/v1/tenant/x402-settlement-quota',
    legacyPath: null,
    status: 'proposed',
    timeoutMs: 3000,
    idempotency: 'read-only',
    summary: '租户 x402 结算额度读取（getTenantSettlementQuota；缺 tenantId→400，异常→500 {error}）',
    errorCodes: ['MISSING_TENANT_ID', 'INTERNAL'],
  },
  // P4-2：tenant 写端点补登（无幂等；挑战-确认流程不可安全重试）。
  {
    id: 'tenantX402PayeeChallenge',
    owner: 'G4',
    method: 'POST',
    path: '/internal/v1/tenant/x402-payee/challenge',
    legacyPath: null,
    status: 'proposed',
    timeoutMs: 5000,
    idempotency: 'none',
    summary: '租户 x402 收款地址登记挑战（createPayeeChallenge；非法地址→400 INVALID_PAYEE_ADDRESS，Keel 错误原样透出）',
    errorCodes: ['MISSING_TENANT_ID', 'INVALID_PAYEE_ADDRESS', 'KEEL_ERROR', 'INTERNAL'],
  },
  {
    id: 'tenantX402PayeeRegister',
    owner: 'G4',
    method: 'POST',
    path: '/internal/v1/tenant/x402-payee',
    legacyPath: null,
    status: 'proposed',
    timeoutMs: 10000,
    idempotency: 'none',
    summary: '租户 x402 收款地址登记（registerTenantPayee；带签名缺 typedData→400 INVALID_CHALLENGE；Keel 409 ALREADY_LISTED 走接管不抛 409）',
    errorCodes: ['MISSING_TENANT_ID', 'INVALID_PAYEE_ADDRESS', 'INVALID_CHALLENGE', 'KEEL_ERROR', 'INTERNAL'],
  },
  {
    id: 'tenantX402PayeeRevoke',
    owner: 'G4',
    method: 'DELETE',
    path: '/internal/v1/tenant/x402-payee',
    legacyPath: null,
    status: 'proposed',
    timeoutMs: 5000,
    idempotency: 'none',
    summary: '租户 x402 收款地址撤销（revokeTenantPayee；缺 tenantId→400，异常→500 {error}）',
    errorCodes: ['MISSING_TENANT_ID', 'INTERNAL'],
  },

  // ── G5 可信与声誉 ────────────────────────────────────────────────────────
  {
    id: 'trustX402Receipt',
    owner: 'G5',
    method: 'POST',
    path: '/internal/v1/receipts/x402',
    // 旧 /api/v1/internal/u3/trust/receipts/x402 已于 2026-11-26（P4-2）下线；U3 取 path。
    legacyPath: null,
    status: 'proposed',
    timeoutMs: 10000,
    idempotency: 'derived',
    summary: 'x402 调用回执签发（派生幂等 x402:<chain>:<txHash>；流结束后异步、失败可容忍）',
  },
  {
    id: 'receiptsIssue',
    owner: 'G5',
    method: 'POST',
    path: '/internal/v1/receipts/issue',
    legacyPath: null,
    status: 'proposed',
    timeoutMs: 5000,
    idempotency: 'derived',
    summary: '调用回执签发（派生幂等 exec:<executionId>；流结束后异步、失败可容忍）',
  },
  {
    id: 'receiptsGet',
    owner: 'G5',
    method: 'GET',
    path: '/internal/v1/receipts/:receiptId',
    legacyPath: null,
    status: 'proposed',
    timeoutMs: 3000,
    idempotency: 'read-only',
    summary: '按 receiptId 回查单张回执',
  },
  {
    id: 'receiptsList',
    owner: 'G5',
    method: 'GET',
    path: '/internal/v1/receipts',
    legacyPath: null,
    status: 'proposed',
    timeoutMs: 3000,
    idempotency: 'read-only',
    summary: '按 chain / agentId / subject 列出回执',
  },
  {
    id: 'receiptsSign',
    owner: 'G5',
    method: 'POST',
    path: '/internal/v1/receipts/:receiptId/sign',
    legacyPath: null,
    status: 'proposed',
    timeoutMs: 3000,
    idempotency: 'read-only',
    summary: '用当前平台私钥补签已落库回执（只返回签名，不写库）',
  },
  {
    id: 'reputationOracle',
    owner: 'G5',
    method: 'GET',
    path: '/internal/v1/reputation/oracle',
    legacyPath: null,
    status: 'proposed',
    timeoutMs: 3000,
    idempotency: 'read-only',
    summary: 'PaymentReputationOracle 读取（未部署 / 超时 / RPC 失败返回明确错误码）',
  },
  {
    id: 'reputationSummary',
    owner: 'G5',
    method: 'GET',
    path: '/internal/v1/reputation/summary',
    legacyPath: null,
    status: 'proposed',
    timeoutMs: 3000,
    idempotency: 'read-only',
    summary: 'canonical ReputationRegistry 汇总读取',
  },
  {
    id: 'reputationClients',
    owner: 'G5',
    method: 'GET',
    path: '/internal/v1/reputation/clients',
    legacyPath: null,
    status: 'proposed',
    timeoutMs: 3000,
    idempotency: 'read-only',
    summary: 'canonical ReputationRegistry 客户端地址列表',
  },
  // P6-2a（2026-11-29）G-6：G3（a2a/ranking）宽松读取，未部署/失败返回 null。
  {
    id: 'reputationOracleRead',
    owner: 'G5',
    method: 'POST',
    path: '/internal/v1/reputation/oracle-read',
    legacyPath: null,
    status: 'proposed',
    timeoutMs: 3000,
    idempotency: 'read-only',
    summary: 'PaymentReputationOracle 宽松读取（readOracleReputation；未部署/超时/RPC 失败返回 null）',
  },
]

/** 冻结后的只读视图；业务代码只应从这里取端点定义，禁止手抄路径。 */
export const INTERNAL_ENDPOINTS: readonly Readonly<InternalEndpointSpec>[] = Object.freeze(ALL)

const BY_ID = new Map(INTERNAL_ENDPOINTS.map((e) => [e.id, e]))

export function getInternalEndpoint(id: string): Readonly<InternalEndpointSpec> {
  const spec = BY_ID.get(id)
  if (!spec) throw new Error(`[internal-api] unknown endpoint id: ${id}`)
  return spec
}
