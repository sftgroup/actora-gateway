// ---------------------------------------------------------------------------
// Actora Gateway — 进程内端口绑定（组合根注入）
// ---------------------------------------------------------------------------
// 契约在 domain-ports.ts，实现由 Owner 组提供，index.ts 在挂载路由前绑定。
// 未绑定即抛错：fail-closed，禁止在这里写默认实现（否则 shared/ 必须反向
// import services/，破坏 R2）。
// 契约只在 P3-2-0 改一次，2a～2e 不再改本文件（§7.4.1）。
//
// P5-1（2026-11-28，会签 issue #101 方案甲）：U0 组合根只装配 8 项 —— 5 项常驻
// （agentAccess / delegationAccess / a2aPaymentLog / receipts / reputationChain）
// + 3 项仅回滚态（entitlement / subscriptionAccess / paymentAccess）。其余 18 项
// 在 U0 为未绑定 fail-closed，仅供 U1/U2/U3 各自进程内自装配。
// ---------------------------------------------------------------------------

import type {
  AgentAccessPort,
  AgentAuthorizationPort,
  AgentOwnerLlmPort,
  AgentPayGatePort,
  AgentPayeePort,
  AgentReputationPort,
  A2APaymentLogPort,
  ClaimCodesPort,
  DelegationAccessPort,
  EntitlementPort,
  FiatWebhookPort,
  FreeQuotaPort,
  KeelGatePort,
  PaymentAccessPort,
  PaymentSettlementsPort,
  PaymentsBridgePort,
  ReceiptsIssuePort,
  ReputationChainPort,
  SubscriptionAccessPort,
  SubscriptionQuotePort,
  TenantAlertsPort,
  TenantPayeePort,
  TenantQuotaPort,
  TokenBillingPort,
  UsageRecordPort,
  WebhookDispatchPort,
} from './domain-ports'

// ── 首批（G2 → G4，钱路径） ────────────────────────────────────────────────

let payee: AgentPayeePort | null = null

export function bindAgentPayeePort(p: AgentPayeePort): void {
  payee = p
}

export function agentPayeePort(): AgentPayeePort {
  if (!payee) throw new Error('AgentPayeePort 未绑定')
  return payee
}

let access: AgentAccessPort | null = null

export function bindAgentAccessPort(p: AgentAccessPort): void {
  access = p
}

export function agentAccessPort(): AgentAccessPort {
  if (!access) throw new Error('AgentAccessPort 未绑定')
  return access
}

// ── 第二批：G3 → G4 ────────────────────────────────────────────────────────

let tokenBilling: TokenBillingPort | null = null

export function bindTokenBillingPort(p: TokenBillingPort): void {
  tokenBilling = p
}

export function tokenBillingPort(): TokenBillingPort {
  if (!tokenBilling) throw new Error('TokenBillingPort 未绑定')
  return tokenBilling
}

let tenantQuota: TenantQuotaPort | null = null

export function bindTenantQuotaPort(p: TenantQuotaPort): void {
  tenantQuota = p
}

export function tenantQuotaPort(): TenantQuotaPort {
  if (!tenantQuota) throw new Error('TenantQuotaPort 未绑定')
  return tenantQuota
}

let entitlement: EntitlementPort | null = null

export function bindEntitlementPort(p: EntitlementPort): void {
  entitlement = p
}

export function entitlementPort(): EntitlementPort {
  if (!entitlement) throw new Error('EntitlementPort 未绑定')
  return entitlement
}

let a2aPaymentLog: A2APaymentLogPort | null = null

export function bindA2APaymentLogPort(p: A2APaymentLogPort): void {
  a2aPaymentLog = p
}

export function a2aPaymentLogPort(): A2APaymentLogPort {
  if (!a2aPaymentLog) throw new Error('A2APaymentLogPort 未绑定')
  return a2aPaymentLog
}

let delegationAccess: DelegationAccessPort | null = null

export function bindDelegationAccessPort(p: DelegationAccessPort): void {
  delegationAccess = p
}

export function delegationAccessPort(): DelegationAccessPort {
  if (!delegationAccess) throw new Error('DelegationAccessPort 未绑定')
  return delegationAccess
}

let keelGate: KeelGatePort | null = null

export function bindKeelGatePort(p: KeelGatePort): void {
  keelGate = p
}

export function keelGatePort(): KeelGatePort {
  if (!keelGate) throw new Error('KeelGatePort 未绑定')
  return keelGate
}

// ── 第二批：G2 → G4 ────────────────────────────────────────────────────────

let agentPayGate: AgentPayGatePort | null = null

export function bindAgentPayGatePort(p: AgentPayGatePort): void {
  agentPayGate = p
}

export function agentPayGatePort(): AgentPayGatePort {
  if (!agentPayGate) throw new Error('AgentPayGatePort 未绑定')
  return agentPayGate
}

let freeQuota: FreeQuotaPort | null = null

export function bindFreeQuotaPort(p: FreeQuotaPort): void {
  freeQuota = p
}

export function freeQuotaPort(): FreeQuotaPort {
  if (!freeQuota) throw new Error('FreeQuotaPort 未绑定')
  return freeQuota
}

let paymentAccess: PaymentAccessPort | null = null

export function bindPaymentAccessPort(p: PaymentAccessPort): void {
  paymentAccess = p
}

export function paymentAccessPort(): PaymentAccessPort {
  if (!paymentAccess) throw new Error('PaymentAccessPort 未绑定')
  return paymentAccess
}

let tenantPayee: TenantPayeePort | null = null

export function bindTenantPayeePort(p: TenantPayeePort): void {
  tenantPayee = p
}

export function tenantPayeePort(): TenantPayeePort {
  if (!tenantPayee) throw new Error('TenantPayeePort 未绑定')
  return tenantPayee
}

let subscriptionQuote: SubscriptionQuotePort | null = null

export function bindSubscriptionQuotePort(p: SubscriptionQuotePort): void {
  subscriptionQuote = p
}

export function subscriptionQuotePort(): SubscriptionQuotePort {
  if (!subscriptionQuote) throw new Error('SubscriptionQuotePort 未绑定')
  return subscriptionQuote
}

// ── 第二批：G3 → G2 ────────────────────────────────────────────────────────

let agentAuthorization: AgentAuthorizationPort | null = null

export function bindAgentAuthorizationPort(p: AgentAuthorizationPort): void {
  agentAuthorization = p
}

export function agentAuthorizationPort(): AgentAuthorizationPort {
  if (!agentAuthorization) throw new Error('AgentAuthorizationPort 未绑定')
  return agentAuthorization
}

// ── 第三批：G5 / G2 / G4 跨域（§7.8.1） ────────────────────────────────────
// 未绑定即抛错（fail-closed）；实现由 Owner 组在 3a～3c 提供，组合根在 index.ts 绑定。

let receipts: ReceiptsIssuePort | null = null

export function bindReceiptsPort(p: ReceiptsIssuePort): void {
  receipts = p
}

export function receiptsPort(): ReceiptsIssuePort {
  if (!receipts) throw new Error('ReceiptsIssuePort 未绑定')
  return receipts
}

let reputationChain: ReputationChainPort | null = null

export function bindReputationChainPort(p: ReputationChainPort): void {
  reputationChain = p
}

export function reputationChainPort(): ReputationChainPort {
  if (!reputationChain) throw new Error('ReputationChainPort 未绑定')
  return reputationChain
}

let webhooks: WebhookDispatchPort | null = null

export function bindWebhooksPort(p: WebhookDispatchPort): void {
  webhooks = p
}

export function webhooksPort(): WebhookDispatchPort {
  if (!webhooks) throw new Error('WebhookDispatchPort 未绑定')
  return webhooks
}

let agentReputation: AgentReputationPort | null = null

export function bindAgentReputationPort(p: AgentReputationPort): void {
  agentReputation = p
}

export function agentReputationPort(): AgentReputationPort {
  if (!agentReputation) throw new Error('AgentReputationPort 未绑定')
  return agentReputation
}

let fiatWebhook: FiatWebhookPort | null = null

export function bindFiatWebhookPort(p: FiatWebhookPort): void {
  fiatWebhook = p
}

export function fiatWebhookPort(): FiatWebhookPort {
  if (!fiatWebhook) throw new Error('FiatWebhookPort 未绑定')
  return fiatWebhook
}

let tenantAlerts: TenantAlertsPort | null = null

export function bindTenantAlertsPort(p: TenantAlertsPort): void {
  tenantAlerts = p
}

export function tenantAlertsPort(): TenantAlertsPort {
  if (!tenantAlerts) throw new Error('TenantAlertsPort 未绑定')
  return tenantAlerts
}

let subscriptionAccess: SubscriptionAccessPort | null = null

export function bindSubscriptionAccessPort(p: SubscriptionAccessPort): void {
  subscriptionAccess = p
}

export function subscriptionAccessPort(): SubscriptionAccessPort {
  if (!subscriptionAccess) throw new Error('SubscriptionAccessPort 未绑定')
  return subscriptionAccess
}

let claimCodes: ClaimCodesPort | null = null

export function bindClaimCodesPort(p: ClaimCodesPort): void {
  claimCodes = p
}

export function claimCodesPort(): ClaimCodesPort {
  if (!claimCodes) throw new Error('ClaimCodesPort 未绑定')
  return claimCodes
}

let paymentsBridge: PaymentsBridgePort | null = null

export function bindPaymentsBridgePort(p: PaymentsBridgePort): void {
  paymentsBridge = p
}

export function paymentsBridgePort(): PaymentsBridgePort {
  if (!paymentsBridge) throw new Error('PaymentsBridgePort 未绑定')
  return paymentsBridge
}

let paymentSettlements: PaymentSettlementsPort | null = null

export function bindPaymentSettlementsPort(p: PaymentSettlementsPort): void {
  paymentSettlements = p
}

export function paymentSettlementsPort(): PaymentSettlementsPort {
  if (!paymentSettlements) throw new Error('PaymentSettlementsPort 未绑定')
  return paymentSettlements
}

let usage: UsageRecordPort | null = null

export function bindUsagePort(p: UsageRecordPort): void {
  usage = p
}

export function usagePort(): UsageRecordPort {
  if (!usage) throw new Error('UsageRecordPort 未绑定')
  return usage
}

let agentOwnerLlm: AgentOwnerLlmPort | null = null

export function bindAgentOwnerLlmPort(p: AgentOwnerLlmPort): void {
  agentOwnerLlm = p
}

export function agentOwnerLlmPort(): AgentOwnerLlmPort {
  if (!agentOwnerLlm) throw new Error('AgentOwnerLlmPort 未绑定')
  return agentOwnerLlm
}
