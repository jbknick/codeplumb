# Postiz Case Study Verification (Precise Mode)

Run on 2026-12-31 on an arm64 macOS machine against the locally built plugin (`pnpm build` → `plugin/dist/cli.js`) on branch `codeplumb/audit-cleanup` (based on `main` `fbf2e5fc`), using public repository [`gitroomhq/postiz-app`](https://github.com/gitroomhq/postiz-app) at commit `ac644b13` (874 indexed files).

Everything below was run live in **precise mode** (`scip-typescript` 0.6.2) with an isolated `CODEPLUMB_DATA_DIR`. No private repository data is included.

## Toolchain

| Tool              | Version                                                |
| ----------------- | ------------------------------------------------------ |
| Node              | 26.13.0                                                |
| `scip-typescript` | 0.6.2 (`/usr/local/bin/scip-typescript`)               |
| Target repo       | `gitroomhq/postiz-app` @ `ac644b13` (full git history) |

## Summary: v0.24.1 vs. Verified Local Build

| Feature                                     | v0.24.1 (case study baseline)                                                                                                   | Verified local build (`codeplumb/audit-cleanup`)                                                                                                                                                                                                                                                                                                                                          |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Precise TS indexing (sharded)**           | Unsplit OOM'd at 8.4 GB (551 s); split in 6 took 136 s / 4.3 GB but dropped `@gitroom/*` aliases (0/281 controller→table paths) | **17.0 s total** (`10.1 s` SCIP across **7/7 shards**), 874/874 SCIP docs, 9,098 SCIP edges, 0 parse errors, 0 OOM; `@gitroom/*` aliases preserved                                                                                                                                                                                                                                        |
| **Config (`precise.*`)**                    | `config set precise.maxHeapMb` failed (`Unknown config key`); `precise.maxHeapMb` lost silently to `NODE_OPTIONS`               | `config set precise.shardFiles 150` and `config set precise.maxHeapMb 8192` both succeed; explicit `precise.maxHeapMb` overrides `NODE_OPTIONS`                                                                                                                                                                                                                                           |
| **NestJS handler linking & vertical trace** | 274 endpoints, **0 handler links**; `trace table:Integration --up` reached **0 endpoints**                                      | NestJS controllers (`class_declaration`) + `ClassName.methodName` handlers link cleanly: **192/192** path endpoints linked; `trace table:Integration --up` reaches **35 endpoints** (and frontend React components); `PostsController.createPost` traces down to **all 8 tables** (`Post`, `Tags`, `TagsPosts`, `Automation`, `Comments`, `Integration`, `Organization`, `Notifications`) |
| **Recipe status & drift**                   | `prisma-model` flagged `match_drop` (91 sites) and counted as both `approved` and `stale` at once                               | `rules: 6 (6 approved, 0 stale, 0 unapproved)` and **0 `match_drop`** findings                                                                                                                                                                                                                                                                                                            |
| **Inferred boundary rules**                 | Disconnected apps proposed as `mayUse: (none)` with confidence `1.00`                                                           | Disconnected apps (`apps-*`, 0 incoming and 0 outgoing cross-group edges) drop to confidence **`0.00`**                                                                                                                                                                                                                                                                                   |
| **Duplicates**                              | 16 groups, 5,118 duplicate lines                                                                                                | **16 groups, 47 functions, 5,118 duplicate lines** (Temporal workflows, 11 channel/list pickers, TikTok/TikTok Business, YouTube/GMB, `CopyButton`, `TranslatedLabel`)                                                                                                                                                                                                                    |
| **Blast radius (`review`)**                 | `49aa92ac`: high risk 90/100                                                                                                    | `49aa92ac~1..49aa92ac`: **high (90/100)**, 186 hop-1 consumers, 35 workspace crossings across `IntegrationService`                                                                                                                                                                                                                                                                        |
| **Bug origin (`origin`)**                   | #1 lead right on both `49aa92ac` and `d67137b6`                                                                                 | `49aa92ac`: **#1 `943acec`** (251 days before fix); `d67137b6`: **#1 `e287a14`** (131 days before fix, 100% of fixed lines)                                                                                                                                                                                                                                                               |
| **Rules audit (`staleRefs`)**               | Flagged web addresses and shorthands (`N/A`) as missing repo paths                                                              | Skips bare web addresses and uppercase shorthands (`N/A` no longer flagged on Postiz's `CLAUDE.md`)                                                                                                                                                                                                                                                                                       |

---

## 1. Precise Indexing & Config (`init`, `index`, `config set`)

### Fixes verified

- `packages/cli/src/commands/config.ts`: schema-driven key validation (`CodePlumbConfigSchema`), accepting `precise.*`, `check.base`, and `team.*`, while rejecting read-only `ignored`.
- `packages/core/src/scip/plan-ts.ts`: `configPaths()` follows tsconfig `extends` chains (`tsconfig.json` → `tsconfig.base.json`) and generated shards inherit root `baseUrl`/`paths` as fallback.
- `packages/core/src/scip/run.ts`: explicit `precise.maxHeapMb` overrides any `--max-old-space-size` in `NODE_OPTIONS`, and single-shard TS OOM on >150 files retries automatically in sharded mode.

### Commands & output

```sh
CODEPLUMB_DATA_DIR=/tmp/codeplumb-case-studies/postiz-data node plugin/dist/cli.js config set precise.shardFiles 150
CODEPLUMB_DATA_DIR=/tmp/codeplumb-case-studies/postiz-data node plugin/dist/cli.js config set precise.maxHeapMb 8192
CODEPLUMB_DATA_DIR=/tmp/codeplumb-case-studies/postiz-data node plugin/dist/cli.js index
```

```text
Indexed 874 files in 16996 ms
  symbols:       4262
  function-like: 3374
  edges:         21604
  unresolved:    70
  parse errors:  0
  scip:          874 documents, 9098 edges, 28306 unmapped, 4506 other references, 0 stale, 10993 member references, 25740 external, 2566 unmodeled, 9 inferred edges kept (not resolved by the index)
  precise:       ts ok (10084 ms, 7 of 7 shards), 9 inferred edges kept where the index did not resolve the reference
```

Cross-alias resolution check (`node apps/backend/src/api/routes/posts.controller.ts:236`):

```text
PostsController.createPost (method, exported)
  location:  apps/backend/src/api/routes/posts.controller.ts:234-279
  fan-out:   8
calls  sym:gitroomhq/postiz-app:libraries/nestjs-libraries/src/database/prisma/posts/posts.service.ts#PostsService.createPost
calls  sym:gitroomhq/postiz-app:libraries/nestjs-libraries/src/database/prisma/posts/posts.service.ts#PostsService.mapTypeToPost
calls  sym:gitroomhq/postiz-app:libraries/nestjs-libraries/src/database/prisma/posts/posts.service.ts#PostsService.validatePosts
```

---

## 2. NestJS + Prisma Recipes, Vertical Trace & Drift (`recipe`, `trace`)

### Fixes verified

- `packages/core/src/recipe/engine.ts`:
  - `analysis()` registers `class_declaration` router nodes by class name (`an.declared.set(id.text(), key)`).
  - `receiver()` accepts `type_identifier` in addition to `identifier`.
  - `handlerInfo()` resolves bare method identifiers (e.g. `createPost`) to indexed `ClassName.methodName` symbols (`PostsController.createPost`).
  - `endpoint` rules with omitted `emit.path` default to empty path suffix `[[]]` for bare `@Get()`/`@Post()` decorators.
- `packages/core/src/adapters/recipe.ts`: `ruleStatsOf()` counts emitted nodes as matches for text rules (`language: "text"`) that run during `link`.
- `packages/core/src/recipe/detect.ts`: `recipeStatus()` subtracts `stale.size` from `approved` so `approved + stale + unapproved === total`.

### Verified outputs

- `recipe check --nodes`: `0 routes, 192 endpoints, 0 middleware, 91 tables, 228 reads, 165 writes`
- `recipe status`: `rules: 6 (6 approved, 0 stale, 0 unapproved)`
- `recipe drift`: `NO match_drop!`
- `trace apps/backend/src/api/routes/posts.controller.ts:236` (down): reaches all 8 tables (`Post`, `Tags`, `TagsPosts`, `Automation`, `Comments`, `Integration`, `Organization`, `Notifications`).
- `trace "table:Integration" --up --json`: reaches **35 endpoints** (including `DELETE /integrations`, `GET /integrations/list`, `POST /automations`, `POST /enterprise/delete-channel`, `POST /integrations/:id/nickname`, `POST /integrations/:id/settings`, `POST /integrations/:id/time`, `POST /integrations/disable`, `POST /integrations/enable`, `POST /integrations/extension-refresh`) and traces up to frontend components (`AgentChat`, `GeneratorComponent`).

---

## 3. Duplicates, Blast Radius, Bug Origin & Rules

- **`duplicates`**: `16 groups · 47 functions · 5118 duplicate lines · 1 across workspaces` (Temporal workflows, 11 channel/list pickers, TikTok/TikTok Business, YouTube/GMB, `CopyButton`, `TranslatedLabel`).
- **`review 49aa92ac~1..49aa92ac`**: `Risk: high (90/100)`, `186` hop-1 consumers, `35` workspace boundary crossings on `IntegrationService`.
- **`origin 49aa92ac~1..49aa92ac --head-is-checkout`**: `#1 commit 943acec` (251 days before fix, `RefreshIntegrationService.refreshProcess`).
- **`origin d67137b6~1..d67137b6 --head-is-checkout`**: `#1 commit e287a14` (131 days before fix, 100% of fixed lines, `XProvider.uploadWithRateLimitRetry`).
- **`rules` (inferred)**: All 6 disconnected apps (`apps-backend`, `apps-commands`, `apps-extension`, `apps-frontend`, `apps-orchestrator`, `apps-sdk`) report `mayUse: (none)` with `confidence: 0.00` instead of `1.00`.
- **`rules audit` (`staleRefs`)**: 4 instruction files discovered (`.github/copilot-instructions.md`, `CLAUDE.md`, `apps/frontend/AGENTS.md`, `apps/frontend/CLAUDE.md`), 100 rules split, `N/A` no longer falsely flagged as a missing path.
- **Harness-native `describe` & `overview` (`#745`)**: Claimed 3 functions (`pending`: `2192 -> 2189`), `3/3` accepted by validator (`0` rejected, `0` fallbacks, zero external `claude -p`), workspace overview saved and read back cleanly.
- **Live Explorer (`codeplumb map`) & `--port` conflict**: Started live server on `127.0.0.1:43123`; verified both API responses (HTTP 200) and live browser rendering across `#/project-map` (7 workspaces, 874 files, 4,262 symbols, 21,690 edges; `1,126 nodes · 3,265 edges`), `#/duplicates` (16 groups, 47 functions, ~5,100 lines, side-by-side diff), `#/endpoints` (891 nodes, 930 edges, 5 lanes), `#/api-tables` (387 nodes, 668 edges, 3 lanes), and `#/feature-path` (192 endpoints; `GET /admin/stats` traced through `AdminController.getStats` → `AdminStatsService` → `AdminStatsRepository` → `Errors`, `Integration`, `OAuthApp`, `OAuthAuthorization`, `Post`) with **zero console errors and zero 4xx/5xx API responses**. Invoking `map --port 43124` while running on `43123` exited 1 with an explicit conflict message.
- **Action / Protocol / Team regression suite**: `vitest run action/ packages/protocol/ packages/core/src/team/` passed **88/88 test files (1,852/1,852 tests)**.
