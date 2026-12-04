# @actora/gateway

[![CI](https://github.com/sftgroup/actora-gateway/actions/workflows/ci.yml/badge.svg)](https://github.com/sftgroup/actora-gateway/actions/workflows/ci.yml)

Actora Gateway — JSON-RPC 执行层与多租户 LLM 代理：钱包登录、Agent 运行时、
订阅与计费、信誉、A2A、以及 MCP 服务（52 个工具）。

- 运行时：TypeScript / Node.js 22
- 存储：PostgreSQL（`db/migrations`，77 个迁移）+ Redis（限流与会话）
- 默认端口：3090

## 本地启动

```bash
cp .env.example .env      # 填入 DATABASE_URL / REDIS_URL / JWT_SECRET 等
npm ci
for f in db/migrations/*.sql; do psql "$DATABASE_URL" -f "$f"; done
npm run dev
```

## 常用命令

| 命令 | 说明 |
|---|---|
| `npm run dev` | 开发模式（tsx watch） |
| `npm run build` | 编译到 `dist/` |
| `npm start` | 运行编译产物 |
| `npm run typecheck` | 类型检查 |
| `npm test` | 单元测试（vitest） |

## 部署与 CI 差异

本仓是**公开分发镜像**：部署件（`deploy/`、`scripts/aa-l12-heal-verify.mjs`）与
monorepo 专属测试（`test/u2-split-routing`、`test/route-ownership`）不随本仓分发，
部署与完整门禁只在私有主仓执行。

因此本仓 CI 是**主仓门禁的公开子集**（typecheck + 单测 + build + gitleaks）：
不含 `check-u3-boundaries.mjs`（跨域边界）、`check-route-ownership.mjs`（41 前缀归属）
与 `u2-split-routing`。**公开仓 CI 通过 ≠ 主仓门禁通过。**

### 发布契约（公开构件 + 私有部署件）
主仓是唯一发布编排点：由 `release-gateway.yml` 构建不可变制品 `gateway-<sha12>.tgz`
（dist 内容 + package/lock + ecosystem + db/migrations + `ARTIFACT.json`），生产用
`gw_deploy.py --from-artifact` 消费；发布/部署凭据只在私有主仓。

本仓提供**公开构件工作流** `.github/workflows/release-artifact.yml`（手动触发）：用同一份
源码构建**同规格**制品，校验 `ARTIFACT.json.commit` 后作为 GitHub artifact 留存 30 天，
供审计 / 自建 / 交叉校验。它**不部署、不带任何 Secret**；生产部署件（`gw_deploy.py`、凭据）
仍只在私有主仓。

## MCP 端点

| 路径 | 工具数 | 说明 |
|---|---|---|
| `/mcp` | 52 | 聚合入口 |
| `/mcp/platform` | 43 | 平台侧工具 |
| `/mcp/tenant` | 9 | 租户侧工具（需 Bearer token） |

## 文档

- 官网与文档：<https://actora.codes/docs/sdk>
- 安全策略：[SECURITY.md](SECURITY.md)
- 贡献指南：[CONTRIBUTING.md](CONTRIBUTING.md)

## 许可

Apache License 2.0，见 [LICENSE](LICENSE) 与 [NOTICE](NOTICE)。"Actora" 名称与 Logo 不随许可证授权，见 [TRADEMARK.md](TRADEMARK.md)。
