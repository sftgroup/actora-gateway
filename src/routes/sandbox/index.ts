// ---------------------------------------------------------------------------
// Actora Gateway — Sandbox Agents (M1 / M2 / M4 / M5)
// ---------------------------------------------------------------------------
// 挂载于 /api/v1/sandbox（apiKeyAuth + authMiddleware）。
// 沙盒 = 不上链的试用身份：chain='sandbox'、source='sandbox'，负 ID 与链上
// 正 ID 永不相撞；不能收款、不进公开目录，上线后由 `superseded_by` 指向真实
// agentId，自测流水按 agent_id 保留（不删除）。
//
//   POST  /agents                  — 创建沙盒 Agent（校验 endpoint 出网安全）
//   GET   /agents                  — 列出自己的沙盒（含探测结果 / 已上线标记）
//   POST  /agents/:id/probe        — 探测 MCP 端点（initialize + tools/list）
//   POST  /agents/:id/test         — 只读自测（tools/list / tools/call，独立限速）
//   PATCH /agents/:id              — 补齐上线资料（收款地址 / 按次价）
//   GET   /agents/:id/preflight    — 上线预检 5 项
//   POST  /agents/:id/publish      — 绑定已上链的 Agent，沙盒退出（日志保留）
//   GET   /agents/:id/flows        — 调用流水（试用自测 + 上线后的按次付费）
//
// 失败分类见 services/sandbox-probe.ts：blocked / dns_failed / connect_failed /
// http_error / not_mcp / no_tools。
// ---------------------------------------------------------------------------

import { Router } from 'express'
import agentsRouter from './agents'
import testRouter from './test'
import preflightRouter from './preflight'
import publishRouter from './publish'
import trialLinksRouter from './trial-links'
import flowsRouter from './flows'

const router = Router()

router.use(agentsRouter)
router.use(testRouter)
router.use(preflightRouter)
router.use(publishRouter)
router.use(trialLinksRouter)
router.use(flowsRouter)

export { SANDBOX_AGENT_LIMIT, SANDBOX_MIN_SELF_TESTS, SANDBOX_TEST_RPM } from './limits'
export type { PreflightCheck, PreflightWarning } from './preflight'

export default router
