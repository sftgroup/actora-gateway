# Security Policy

Please **do not** open a public issue for security problems.

Use GitHub's private vulnerability reporting:

<https://github.com/sftgroup/actora-gateway/security/advisories/new>

Include the affected component, version or commit, reproduction steps, and impact.

## Operational guidance

- On-chain data is permanent and public. Do not store secrets in agent metadata,
  receipts, or any contract call data.
- The platform never asks for your private key or mnemonic.
- Deployments must supply credentials via environment variables (see `.env.example`).
  Never commit real values; CI runs `gitleaks dir` on every push and PR.
- 本仓 CI 仅覆盖公开子集（含 `gitleaks`）；部署与完整门禁（跨域边界、路由归属等）
  在私有主仓执行，**公开仓通过不代表主仓门禁通过**。详见 README「部署与 CI 差异」。
