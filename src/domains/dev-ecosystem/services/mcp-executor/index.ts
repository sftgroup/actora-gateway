// ---------------------------------------------------------------------------
// Actora Gateway — MCP Tool Executor (split from mcp.ts, R7)
// ---------------------------------------------------------------------------
// Chain resolution + the executeToolCall dispatcher. Tool implementations live
// under ./handlers (and ./handlers/agent-call for actora_agent_call).
// ---------------------------------------------------------------------------

import { CHAINS } from '../../../../services/chain-config'
import type { AgentX402Quote } from '../../../../entries/u3-http-clients/payments'
import { MCP_TOOLS } from '../../../../routes/mcp-tools'
import { CHAIN_LABELS, MCP_CHAINS, resolveMcpChain } from './chains'
import { loopErrorText } from './chat'
import { handlers } from './handlers'
import type { PaymentGateResult } from './types'

// ── Tool Executor ───────────────────────────────────────────────────────────

async function executeToolCall(
  name: string,
  args: Record<string, unknown>,
  ctx?: {
    clientIp?: string
    paymentTx?: string
    /** X-Api-Key 解析出的无钱包租户（Stripe 订阅者）。 */
    apiKeyTenant?: { id: string; walletAddress: string; planId: string; planSlug: string; quotaDaily: number }
    /** 402 挑战里的资源地址（默认 MCP 入口；REST 调用方传入自己的 URL）。 */
    resourceUrl?: string
    /**
     * Keel 托管 x402 gate（仅 REST 入口注入）。返回 null 表示该链/资产
     * 不在 Keel 支持范围，调用方回退到自研 txHash 轨。
     */
    paymentGate?: (
      quote: AgentX402Quote,
      resourceUrl: string,
    ) => Promise<PaymentGateResult | null>
  }
): Promise<unknown> {
  // 部分工具自带 chain 语义：listing 工具接受 "central"（链下 agent），租户工具无链概念。
  // 这些工具跳过统一的链解析，由下游 REST 路由校验具体 chain。
  const SELF_CHAINED = new Set([
    'actora_listing_get', 'actora_listing_set', 'actora_listing_price',
    'actora_listing_delist', 'actora_endpoint_probe',
  ])
  const CHAIN_AGNOSTIC = new Set(['actora_tenant_plans', 'actora_tenant_usage', 'actora_endpoint_status'])
  const ck = resolveMcpChain(args) ?? ((SELF_CHAINED.has(name) || CHAIN_AGNOSTIC.has(name)) ? 'bsc' : null)
  if (!ck) {
    return { error: `unsupported chain "${String(args.chain)}" (use ${MCP_CHAINS.join(' | ')})`, tool: name, chain: String(args.chain) }
  }
  const chain = CHAINS[ck]
  const chainLabel = CHAIN_LABELS[ck as 'bsc' | 'ethereum' | 'base']
  const chainId = CHAINS[ck].chainId

  try {
    const handler = handlers[name]
    if (!handler) {
      return { error: `Unknown tool: ${name}`, availableTools: MCP_TOOLS.map(t => t.name) }
    }
    return await handler({
      name,
      args,
      ck,
      chain,
      chainLabel,
      chainId,
      clientIp: ctx?.clientIp,
      paymentTx: ctx?.paymentTx,
      apiKeyTenant: ctx?.apiKeyTenant,
      resourceUrl: ctx?.resourceUrl,
      paymentGate: ctx?.paymentGate,
    })
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err)
    return { error: msg, tool: name, chain: chainLabel }
  }
}

export { executeToolCall, loopErrorText }
