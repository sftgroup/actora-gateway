// ---------------------------------------------------------------------------
// Actora Gateway — Admin key extraction / check
// ---------------------------------------------------------------------------
// Shared-secret auth for admin routes.
// Pass via Authorization: Bearer <ADMIN_KEY> or X-Admin-Key header.
// Reads process.env.ADMIN_KEY at call time (tests may set it after import).
// ---------------------------------------------------------------------------

import { Request } from 'express'

/** Extract the admin token from the request (Authorization Bearer first, then X-Admin-Key). */
export function adminTokenFrom(req: Request): string | undefined {
  const authHeader = req.headers.authorization
  if (authHeader && authHeader.startsWith('Bearer ')) return authHeader.slice(7)
  const xAdminKey = req.headers['x-admin-key'] as string | undefined
  return xAdminKey || undefined
}

/** True when the request carries the platform ADMIN_KEY (empty ADMIN_KEY → false). */
export function isAdminRequest(req: Request): boolean {
  const adminKey = process.env.ADMIN_KEY
  const token = adminTokenFrom(req)
  return Boolean(token && adminKey && token === adminKey)
}
