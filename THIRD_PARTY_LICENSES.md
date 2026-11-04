# Third-Party Licenses

Direct dependencies of this repository and the license each declares.
Transitive dependencies are not enumerated; run the commands below before a release.

```bash
npx license-checker --summary --production
npx license-checker --onlyAllow "MIT;ISC;Apache-2.0;BSD-2-Clause;BSD-3-Clause;0BSD;MPL-2.0"
```

## `@actora/gateway`

| Dependency | Version range | License |
|---|---|---|
| `@0xinfrax/aa-sdk` | `0.2.1` | **First-party**, license metadata pending — see note below |
| `@actora/sdk` | `^0.24.1` | MIT |
| `@keelcodes/payments` | `^0.3.1` | MIT |
| `@keelcodes/sdk` | `^2.7.1` | MIT |
| `@types/cors` | `^2.8.17` | MIT |
| `@types/express` | `^4.17.21` | MIT |
| `@types/jsonwebtoken` | `^9.0.7` | MIT |
| `@types/node` | `^22.0.0` | MIT |
| `@types/pg` | `^8.11.10` | MIT |
| `@types/supertest` | `^7.2.1` | MIT |
| `cors` | `^2.8.5` | MIT |
| `dotenv` | `^16.4.5` | BSD-2-Clause |
| `ethers` | `^6.13.0` | MIT |
| `express` | `^4.21.0` | MIT |
| `express-rate-limit` | `^7.4.0` | MIT |
| `helmet` | `^8.0.0` | MIT |
| `ioredis` | `^5.4.1` | MIT |
| `jsonwebtoken` | `^9.0.2` | MIT |
| `pg` | `^8.13.0` | MIT |
| `supertest` | `^7.2.2` | MIT |
| `tsx` | `^4.19.0` | MIT |
| `typescript` | `^5.5.0` | Apache-2.0 |
| `viem` | `^2.55.0` | MIT |
| `vitest` | `^4.1.10` | MIT |
| `wagmi` | `^2.19.5` | MIT |

## Note: first-party packages without declared license metadata

Two published packages used in the tree do not declare `license` in their
`package.json` and ship no `LICENSE` file:

- `@0xinfrax/aa-sdk@0.2.1` (`gateway/`)
- `@pocketx/sdk@0.1.1` (`mobile/`)

Both are published under the same npm maintainer account (`stevenwang000x`) as
`@actora/*` and `@keelcodes/*`, i.e. they are **first-party packages** owned by
this project, not third-party dependencies. They are excluded from the
third-party inventory above and do not block open-sourcing by themselves.

Action: add `"license": "MIT"` plus a `LICENSE` file in both packages' source
repositories, then republish with a patch bump.
