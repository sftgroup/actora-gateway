// ---------------------------------------------------------------------------
// Actora Gateway — Chat Completions Proxy
// ---------------------------------------------------------------------------
// POST /api/v1/chat/completions
// Resolves tenant API key, proxies to LLM, streams back, records usage.
// ---------------------------------------------------------------------------

import { Router, Request, Response } from 'express'
import { getPool } from '../lib/db'
import { decryptApiKey } from '../lib/crypto'
import { config } from '../config'
import { resolveTenantKey } from '../services/tenant-keys'
import { tenantQuotaPort, tokenBillingPort } from '../shared/contracts'
import { recordUsage } from '../services/usage'

const router = Router()

router.post('/chat/completions', async (req: Request, res: Response) => {
  const tenant = req.tenant
  if (!tenant) {
    res.status(401).json({ error: 'Unauthorized' })
    return
  }

  const {
    model,
    messages,
    tools,
    stream,
    key_source,
    tenant_key_id,
    temperature,
    max_tokens,
  } = req.body

  let apiKey: string
  let endpoint: string
  let keySource: string
  let platformKeyId: string | null = null
  let tenantKeyId: string | null = null
  let resolvedModel = model || config.defaultModel

  const pool = getPool()

  try {
    if (key_source === 'tenant_owned' && tenant_key_id) {
      // ── BYOK Mode ──
      // tenant_api_keys.id is a UUID column — resolveTenantKey shape-guards it so
      // a malformed id returns the intended 400 instead of a PG "invalid input
      // syntax" error surfacing as a 500.
      const tk = await resolveTenantKey(tenant_key_id, tenant.id)
      if (!tk) {
        res.status(400).json({ error: 'Tenant API key not found or inactive' })
        return
      }
      apiKey = tk.key
      endpoint = tk.endpoint
      resolvedModel = model || tk.model || resolvedModel
      keySource = 'tenant_owned'
      tenantKeyId = tk.id
    } else if (tenant.quotaDaily > 0) {
      // ── Platform Mode ──
      // Quota gate lives here (not in the global rate limiter) so BYOK traffic
      // is never blocked by platform-token exhaustion. Uses the live Redis
      // counter with a usage_logs fallback.
      const exceeded = await tenantQuotaPort().check(tenant.id, {
        quotaDaily: tenant.quotaDaily,
        quotaMonthly: tenant.quotaMonthly,
      })
      if (exceeded) {
        res.status(429).json({
          error: exceeded.limitType === 'daily_quota'
            ? 'Daily quota exceeded. Upgrade your plan or switch to BYOK mode.'
            : 'Monthly quota exceeded. Upgrade your plan or switch to BYOK mode.',
          limit: exceeded.limit,
          used: exceeded.used,
          limit_type: exceeded.limitType,
        })
        return
      }

      const planRow = await pool.query(
        `SELECT platform_models FROM plans WHERE id = $1`,
        [tenant.planId]
      )
      const planModels = planRow.rows[0]?.platform_models || []

      let matchedModel: { provider: string; model: string } | null = null
      if (resolvedModel) {
        matchedModel = planModels.find(
          (m: { model: string }) => m.model === resolvedModel
        ) || planModels[0]
      } else {
        matchedModel = planModels[0]
      }

      if (!matchedModel) {
        res.status(400).json({
          error: 'No platform models available on current plan',
          available_models: planModels.map((m: { model: string }) => m.model),
        })
        return
      }

      const keyRow = await pool.query(
        `SELECT * FROM platform_api_keys
         WHERE provider = $1 AND $2 = ANY(plan_ids) AND is_active = true
         ORDER BY random() LIMIT 1`,
        [matchedModel.provider, tenant.planId]
      )
      if (keyRow.rows.length === 0) {
        res.status(500).json({ error: 'No platform API key available' })
        return
      }

      const pk = keyRow.rows[0]
      apiKey = decryptApiKey(pk.api_key, config.masterEncryptionKey)
      endpoint = pk.endpoint
      resolvedModel = matchedModel.model
      keySource = 'platform'
      platformKeyId = pk.id
    } else {
      res.status(400).json({
        error: 'No LLM access configured',
        hint: 'Add a BYOK API key in tenant settings or upgrade to a paid plan',
      })
      return
    }

    // ── Proxy to LLM ──
    const llmBody: Record<string, unknown> = {
      model: resolvedModel,
      messages,
      stream: true,
    }
    if (tools) llmBody.tools = tools
    if (temperature !== undefined) llmBody.temperature = temperature
    if (max_tokens) llmBody.max_tokens = max_tokens

    // 客户端提前断开时中止上游 LLM 请求，避免孤儿连接继续计费/占资源。
    const abort = new AbortController()
    const onClientClose = () => { if (!res.writableEnded) abort.abort() }
    res.on('close', onClientClose)

    const llmResponse = await fetch(`${endpoint}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${apiKey}`,
      },
      body: JSON.stringify(llmBody),
      signal: abort.signal,
    })

    if (!llmResponse.ok) {
      res.off('close', onClientClose)
      const errText = await llmResponse.text()
      res.status(llmResponse.status).json({ error: `LLM error: ${errText}` })
      return
    }

    // ── SSE Stream Pipe ──
    // 禁压缩（不设 Content-Encoding）、禁缓冲（X-Accel-Buffering: no + 自控 flushHeaders）。
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no',
    })
    res.flushHeaders()

    const reader = llmResponse.body?.getReader()
    if (!reader) {
      res.off('close', onClientClose)
      res.status(500).json({ error: 'No response from LLM' })
      return
    }

    const decoder = new TextDecoder()
    let buffer = ''
    let totalPrompt = 0
    let totalCompletion = 0
    let totalTokens = 0

    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break

        buffer += decoder.decode(value, { stream: true })
        const lines = buffer.split('\n')
        buffer = lines.pop() ?? ''

        for (const line of lines) {
          res.write(line + '\n')

          if (line.startsWith('data: ') && !line.includes('[DONE]')) {
            try {
              const data = JSON.parse(line.slice(6))
              if (data.usage) {
                totalPrompt = data.usage.prompt_tokens || 0
                totalCompletion = data.usage.completion_tokens || 0
                totalTokens = data.usage.total_tokens || 0
              }
            } catch { /* skip parse errors */ }
          }
        }
      }

      if (buffer) {
        res.write(buffer + '\n')
      }
    } finally {
      res.off('close', onClientClose)
      reader.releaseLock()
    }

    recordUsage({
      tenantId: tenant.id,
      keySource,
      platformKeyId,
      tenantKeyId,
      model: resolvedModel,
      tokensPrompt: totalPrompt,
      tokensCompletion: totalCompletion,
      tokensTotal: totalTokens,
      toolCalls: Array.isArray(tools) ? tools.length : 0,
    })

    if (keySource === 'platform' && totalTokens > 0) {
      // 月度额度 → token 包 依次扣减（Redis 计数 + 包额度记账）
      tokenBillingPort().billPlatformTokens(tenant.id, totalTokens).catch(() => {})
    }

    res.end()
  } catch (err) {
    // 客户端主动断开触发 abort 属预期路径，不回写错误响应。
    if (res.destroyed || (err instanceof Error && err.name === 'AbortError')) return
    if (!res.headersSent) {
      res.status(500).json({ error: 'Internal proxy error' })
    }
  }
})

export default router
