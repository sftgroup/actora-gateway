// ---------------------------------------------------------------------------
// Actora Gateway — Admin Auth Middleware
// ---------------------------------------------------------------------------
// Simple shared-secret auth for admin routes.
// Pass via Authorization: Bearer <ADMIN_KEY> or X-Admin-Key header.
// ---------------------------------------------------------------------------

import { Request, Response, NextFunction } from 'express'
import { adminTokenFrom } from '../lib/admin-key'

export function adminAuth(req: Request, res: Response, next: NextFunction): void {
  const adminKey = process.env.ADMIN_KEY

  if (!adminKey) {
    res.status(500).json({ error: 'Admin key not configured on server' })
    return
  }

  if (adminTokenFrom(req) !== adminKey) {
    res.status(401).json({ error: 'Unauthorized: invalid admin key' })
    return
  }

  next()
}
