// ---------------------------------------------------------------------------
// Actora Gateway — MCP gateway handlers (tenant / health / conversation & tasks)
// ---------------------------------------------------------------------------

import { config } from '../../../../../config'
import { CHAINS } from '../../../../../services/chain-config'
import { collectChat } from '../chat'
import { gatewayAuthHeaders, gatewayDelete, gatewayGet, gatewayPost } from '../gateway-client'
import type { ToolHandler } from '../types'

export const gatewayHandlers: Record<string, ToolHandler> = {
  'actora_gateway_tenant': async ({ args }) => {
    // 兼容两种取值来源：工具参数 access_token（与其余工具一致，Bearer 头会自动注入）
    // 与历史参数名 accessToken。
    const token = (args.access_token ?? args.accessToken) as string
    if (!token) return { error: 'access_token required' }
    const res = await fetch(`http://127.0.0.1:${config.port}/api/v1/tenant/me`, { headers: { Authorization: `Bearer ${token}` } })
    if (!res.ok) return { error: `HTTP ${res.status}`, detail: await res.text() }
    return res.json()
  },
  'actora_gateway_health': async () => {
    return {
      status: 'ok',
      time: new Date().toISOString(),
      chains: {
        bsc: { chainId: config.chainIdBsc, rpcUrl: CHAINS.bsc.rpcUrl, identityRegistry: config.identityRegistryBsc, subscriptionManager: config.subscriptionManagerBsc, a2aProtocol: config.a2aProtocolBsc, reputationRegistry: config.reputationRegistryBsc },
        ethereum: { chainId: config.chainIdEthereum, rpcUrl: CHAINS.ethereum.rpcUrl, identityRegistry: config.identityRegistryEthereum, subscriptionManager: config.subscriptionManagerEthereum, a2aProtocol: config.a2aProtocolEthereum, reputationRegistry: config.reputationRegistryEthereum },
        base: { chainId: config.chainIdBase, rpcUrl: CHAINS.base.rpcUrl, identityRegistry: config.identityRegistryBase, subscriptionManager: config.subscriptionManagerBase, a2aProtocol: config.a2aProtocolBase, reputationRegistry: config.reputationRegistryBase },
      },
    }
  },
  'actora_gateway_chat': async ({ args }) => {
    const message = args.message as string
    if (!message) return { error: 'message is required' }
    const auth = gatewayAuthHeaders(args)
    if (auth.error) return { error: auth.error }
    const body: Record<string, unknown> = { message }
    if (args.agent_id !== undefined) body.agentId = Number(args.agent_id)
    if (args.prompt !== undefined) body.prompt = args.prompt
    if (args.history !== undefined) body.history = args.history
    if (args.tenant_key_id !== undefined) body.tenantKeyId = args.tenant_key_id
    return collectChat(auth.headers, body)
  },
  'actora_gateway_create_session': async ({ args }) => {
    const auth = gatewayAuthHeaders(args)
    if (auth.error) return { error: auth.error }
    const body: Record<string, unknown> = {}
    if (args.agent_id !== undefined) body.agentId = Number(args.agent_id)
    if (args.title !== undefined) body.title = args.title
    return gatewayPost('/sessions', auth.headers, body)
  },
  'actora_gateway_create_task': async ({ args }) => {
    const sessionId = args.session_id as string
    const message = args.message as string
    if (!sessionId || !message) return { error: 'session_id and message are required' }
    const auth = gatewayAuthHeaders(args)
    if (auth.error) return { error: auth.error }
    const body: Record<string, unknown> = { message }
    if (args.agent_id !== undefined) body.agentId = Number(args.agent_id)
    if (args.prompt !== undefined) body.prompt = args.prompt
    if (args.tenant_key_id !== undefined) body.tenantKeyId = args.tenant_key_id
    return gatewayPost(`/sessions/${encodeURIComponent(sessionId)}/tasks`, auth.headers, body)
  },
  'actora_gateway_get_task': async ({ args }) => {
    const taskId = args.task_id as string
    if (!taskId) return { error: 'task_id is required' }
    const auth = gatewayAuthHeaders(args)
    if (auth.error) return { error: auth.error }
    return gatewayGet(`/tasks/${encodeURIComponent(taskId)}`, auth.headers)
  },
  'actora_gateway_list_tasks': async ({ args }) => {
    const sessionId = args.session_id as string
    if (!sessionId) return { error: 'session_id is required' }
    const auth = gatewayAuthHeaders(args)
    if (auth.error) return { error: auth.error }
    return gatewayGet(`/sessions/${encodeURIComponent(sessionId)}/tasks`, auth.headers)
  },
  'actora_gateway_cancel_task': async ({ args }) => {
    const taskId = args.task_id as string
    if (!taskId) return { error: 'task_id is required' }
    const auth = gatewayAuthHeaders(args)
    if (auth.error) return { error: auth.error }
    return gatewayDelete(`/tasks/${encodeURIComponent(taskId)}`, auth.headers)
  },
}
