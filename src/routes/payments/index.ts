// ---------------------------------------------------------------------------
// Actora Gateway — Unified payments endpoint (P5)
// ---------------------------------------------------------------------------
// One transport entry for every payment rail, backed by the generic
// @0xinfrax/payments engine + the Actora payments bridge:
//
//   POST /api/v1/payments          → create a payment (fiat checkout / chain
//                                    intent / x402 subscription)
//   POST /api/v1/payments/verify   → verify an on-chain payment tx + record a
//                                    receipt (no balance ledger)
//   GET  /api/v1/payments/access   → unified access check (chain OR fiat/x402)
//   GET  /api/v1/payments/info     → rails discovery / pricing
//   GET  /api/v1/payments/quote    → x402 v2 challenge for a protected resource
//   POST /api/v1/payments/webhook  → provider webhook (fiat)
//
// Auth: public by default — payment security rests on the on-chain credential
// itself (the module verifies signatures / txs; forged proofs never settle).
// SDK callers may still pass a Bearer token which is forwarded to the engine
// callers as-is (transport-level auth is opt-in per deployment).
//
// This module only assembles the per-area routers below; route handlers and
// shared helpers live in their own files under ./payments/.
// ---------------------------------------------------------------------------

import { Router } from 'express'
import stripeRouter from './stripe'
import platformOrdersRouter from './platform-orders'
import assetsRouter from './assets'
import intentsRouter from './intents'
import planOrdersRouter from './plan-orders'
import packOrdersRouter from './pack-orders'
import webhookRouter from './webhook'
import accessRouter from './access'
import infoRouter from './info'
import quoteRouter from './quote'
import a2aRouter from './a2a'

const router = Router()

// Mount order mirrors the original single-file registration order exactly.
router.use(stripeRouter)
router.use(platformOrdersRouter)
router.use(assetsRouter)
router.use(intentsRouter)
router.use(planOrdersRouter)
router.use(packOrdersRouter)
router.use(webhookRouter)
router.use(accessRouter)
router.use(infoRouter)
router.use(quoteRouter)
router.use(a2aRouter)

export default router
