// ---------------------------------------------------------------------------
// AgentX Gateway — Agent Payer Auth Middleware
// ---------------------------------------------------------------------------
// Combined auth for /api/v1/admin/agent-payers:
//   - Platform master ADMIN_KEY (Authorization: Bearer <ADMIN_KEY> / X-Admin-Key)
//     → scope 'admin'（平台全量，保留原 SDK AgentWalletConfig 行为）
//   - Tenant API key（X-Api-Key）
//     → scope 'tenant'（租户作用域，路由层再按 agent 归属收窄）
// 其余凭证一律 401。
// ---------------------------------------------------------------------------

import { Request, Response, NextFunction } from 'express'
import { apiKeyAuth } from './auth'

export interface AgentPayerAuth {
  /** 'admin'（平台主密钥）| 'tenant'（租户 API Key） */
  scope: 'admin' | 'tenant'
}

declare global {
  namespace Express {
    interface Request {
      agentPayerAuth?: AgentPayerAuth
    }
  }
}

export function agentPayerAuth(req: Request, res: Response, next: NextFunction): void {
  const adminKey = process.env.ADMIN_KEY
  const authHeader = req.headers.authorization
  const xAdminKey = req.headers['x-admin-key'] as string | undefined

  let token: string | undefined
  if (authHeader && authHeader.startsWith('Bearer ')) {
    token = authHeader.slice(7)
  } else if (xAdminKey) {
    token = xAdminKey
  }

  // 平台主密钥 → 全量 scope
  if (token && adminKey && token === adminKey) {
    req.agentPayerAuth = { scope: 'admin' }
    next()
    return
  }

  // 租户 API Key → 租户 scope（apiKeyAuth 负责解析 req.tenant，失败自答 401/403）
  if (req.headers['x-api-key']) {
    req.agentPayerAuth = { scope: 'tenant' }
    apiKeyAuth(req, res, next)
    return
  }

  res.status(401).json({ error: 'Unauthorized: admin key or tenant API key required' })
}
