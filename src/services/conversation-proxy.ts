// Actora Gateway — Conversation Proxy
// Forwards agent conversation requests to the Conversation Service microservice

import { config } from '../config'

/**
 * SSE 连接超时：只约束「建立连接 + 等到响应头」的时间；响应头一到就清除，
 * 不限制流的总时长（长对话可能持续数分钟）。
 */
const SSE_CONNECT_TIMEOUT_MS = 10_000

export class ConversationProxy {
  constructor(
    private readonly serviceUrl: string = config.conversationServiceUrl,
    private readonly internalToken: string = config.conversationServiceToken,
  ) {}

  /** Base headers for internal calls to the Conversation Service. */
  private baseHeaders(extra: Record<string, string> = {}): Record<string, string> {
    return {
      'Content-Type': 'application/json',
      'X-Internal-Token': this.internalToken,
      ...extra,
    }
  }

  /**
   * SSE 请求头：声明期望事件流，并要求上游关闭缓冲（X-Accel-Buffering 对
   * nginx 生效）。网关→客户端一侧的响应头由路由层 writeHead 统一设置。
   */
  private sseHeaders(extra: Record<string, string> = {}): Record<string, string> {
    return this.baseHeaders({
      Accept: 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
      ...extra,
    })
  }

  /**
   * 流式 fetch：仅对「连接 + 首字节」设超时，响应头到达后立即清除计时器。
   * 不能用 AbortSignal.timeout —— 它覆盖整条流，会截断长 SSE。
   */
  private async fetchStream(
    url: string,
    init: RequestInit,
    connectTimeoutMs = SSE_CONNECT_TIMEOUT_MS,
  ): Promise<Response> {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), connectTimeoutMs)
    try {
      return await fetch(url, { ...init, signal: controller.signal })
    } finally {
      clearTimeout(timer)
    }
  }

  /** Create a chat session (dialog container for parallel tasks). */
  async createSession(params: {
    sessionId?: string
    agentId?: number
    endUserId?: string
    title?: string
    tenantAddress: string
  }): Promise<Response> {
    return fetch(`${this.serviceUrl}/sessions`, {
      method: 'POST',
      headers: this.baseHeaders({ 'X-Tenant-Address': params.tenantAddress }),
      body: JSON.stringify({
        sessionId: params.sessionId,
        agentId: params.agentId,
        endUserId: params.endUserId,
        title: params.title,
      }),
    })
  }

  /** Create a task inside a session — returns taskId immediately. */
  async createTask(params: {
    sessionId: string
    tenantAddress: string
    agentId?: number
    message: string
    enableMemory?: boolean
    history?: unknown[]
    endUserId?: string
    prompt?: string
    skills?: unknown[]
    /** 多链：判权所用链，随任务落库，取上下文时按同链精确命中 */
    chain?: string
    headerApiKey?: string
    headerEndpoint?: string
    headerModel?: string
  }): Promise<Response> {
    const headers = this.baseHeaders({ 'X-Tenant-Address': params.tenantAddress })
    if (params.endUserId) headers['X-End-User-Id'] = params.endUserId
    if (params.headerApiKey) headers['X-Llm-Api-Key'] = params.headerApiKey
    if (params.headerEndpoint) headers['X-Llm-Endpoint'] = params.headerEndpoint
    if (params.headerModel) headers['X-Llm-Model'] = params.headerModel
    return fetch(`${this.serviceUrl}/sessions/${encodeURIComponent(params.sessionId)}/tasks`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        agentId: params.agentId,
        message: params.message,
        enableMemory: params.enableMemory,
        history: params.history,
        prompt: params.prompt,
        skills: params.skills,
        chain: params.chain,
      }),
    })
  }

  /** List tasks of a session. */
  async listTasks(sessionId: string): Promise<Response> {
    return fetch(`${this.serviceUrl}/sessions/${encodeURIComponent(sessionId)}/tasks`, {
      headers: this.baseHeaders(),
    })
  }

  /** Get a single task. */
  async getTask(taskId: string): Promise<Response> {
    return fetch(`${this.serviceUrl}/tasks/${encodeURIComponent(taskId)}`, {
      headers: this.baseHeaders(),
    })
  }

  /** Cancel a queued/running task. */
  async cancelTask(taskId: string): Promise<Response> {
    return fetch(`${this.serviceUrl}/tasks/${encodeURIComponent(taskId)}`, {
      method: 'DELETE',
      headers: this.baseHeaders(),
    })
  }

  /** Open the SSE event stream of a task (piped through to the client). */
  async streamTaskEvents(taskId: string): Promise<Response> {
    return this.fetchStream(`${this.serviceUrl}/tasks/${encodeURIComponent(taskId)}/events`, {
      headers: this.sseHeaders(),
    })
  }

  /**
   * Stream an agent conversation run.
   * Gateway validates JWT/API Key → extracts tenant → forwards to Conversation Service.
   */
  async streamRun(params: {
    agentId?: number
    message: string
    tenantAddress: string
    enableMemory?: boolean
    contextBudget?: number
    history?: { role: 'user' | 'assistant'; content: string }[]
    endUserId?: string
    headerApiKey?: string
    /** Stateless BYOK: caller's LLM endpoint (e.g. DeepSeek) */
    headerEndpoint?: string
    /** Stateless BYOK: caller's LLM model (e.g. deepseek-chat) */
    headerModel?: string
    prompt?: string
    skills?: unknown[]
    /** 多链：判权所用链，取上下文时按同链精确命中（缺省由网关详情接口跨链解析） */
    chain?: string
  }): Promise<Response> {
    const headers = this.sseHeaders({ 'X-Tenant-Address': params.tenantAddress })
    if (params.endUserId) {
      headers['X-End-User-Id'] = params.endUserId
    }
    if (params.headerApiKey) {
      headers['X-Llm-Api-Key'] = params.headerApiKey
    }
    if (params.headerEndpoint) {
      headers['X-Llm-Endpoint'] = params.headerEndpoint
    }
    if (params.headerModel) {
      headers['X-Llm-Model'] = params.headerModel
    }
    return this.fetchStream(`${this.serviceUrl}/runs`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        agentId: params.agentId,
        message: params.message,
        enableMemory: params.enableMemory,
        contextBudget: params.contextBudget,
        history: params.history,
        prompt: params.prompt,
        skills: params.skills,
        chain: params.chain,
      }),
    })
  }
}

// Singleton
let instance: ConversationProxy | null = null

export function getConversationProxy(): ConversationProxy {
  if (!instance) {
    instance = new ConversationProxy()
  }
  return instance
}
