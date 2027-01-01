# Typebot Case Study Verification (Precise Mode)

Run on 2026-12-31 on an arm64 macOS machine against the locally built plugin (`pnpm build` → `plugin/dist/cli.js`) on branch `codeplumb/audit-cleanup`, using public repository [`baptisteArno/typebot.io`](https://github.com/baptisteArno/typebot.io) at commit `392c924b2` (2,463 indexed files).

Everything below was run live in **precise mode** (`scip-typescript` 0.6.2) with an isolated `CODEPLUMB_DATA_DIR`. No private repository data is included.

## Toolchain

| Tool              | Version                                                    |
| ----------------- | ---------------------------------------------------------- |
| Node              | 26.13.0                                                    |
| `scip-typescript` | 0.6.2 (`/usr/local/bin/scip-typescript`)                   |
| Target repo       | `baptisteArno/typebot.io` @ `392c924b2` (full git history) |

## Summary: v0.24.1 vs. Verified Local Build

| Feature                                     | v0.24.1 (case study baseline)                                                                                             | Verified local build (`codeplumb/audit-cleanup`)                                                                                                                                                                                                                                                                                                         |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Precise TS indexing (sharded)**           | ~240 s (4 min), 4.2 GB                                                                                                    | **43.1 s total** (`35.5 s` SCIP across **8/8 shards**), 2,398 SCIP docs, 8,136 SCIP edges, 0 parse errors                                                                                                                                                                                                                                                |
| **Duplicates (`handleSendMessageV1`/`V2`)** | Dropped 409-line `handleSendMessageV1`/`V2` pair (13 groups, 468 lines) due to 5-shingle amplification on scattered edits | **Restored Group #1 (`handleSendMessageV1` / `handleSendMessageV2`, 409 lines, near 0.92)** — **14 groups, 29 functions, 669 duplicate lines** with zero false positives added                                                                                                                                                                           |
| **Rules audit discovery**                   | Only read `AGENTS.md`, missing `.agents/skills/good-code/SKILL.md`                                                        | Automatically discovers **6 files** (including **`.agents/skills/good-code/SKILL.md`**), **192 rules**, only 1 stale ref                                                                                                                                                                                                                                 |
| **Blast radius (`review #2667`)**           | Mixed test files into direct-caller risk count (`14 direct callers`)                                                      | Excludes test files from production risk count (**`10 direct callers`** in risk; hop-1 list shows all 14 including 4 tests)                                                                                                                                                                                                                              |
| **Symbol graph (`node`)**                   | `executeForgedBlock` has 1 production caller outside tests                                                                | Exact 1 production caller (`executeIntegration.ts#executeIntegration`) + 2 test refs, fan-in 4, fan-out 10                                                                                                                                                                                                                                               |
| **Bug origin (`origin`)**                   | `0ab4daccf`: `#1 #924` (3+ years old); `bc6e74554`: stopped at 2024 file move                                             | `0ab4daccf`: **`#1 #924`** (100% of fixed lines, 1,163 days before fix); `bc6e74554`: `#1 8b8c30c`, `#2 #1801` (same-day refactor & 2024 repo restructure)                                                                                                                                                                                               |
| **Vertical trace (`recipe` + `trace`)**     | 0 oRPC endpoints mapped (helper-wrapped `authenticatedProcedure.route(...)`)                                              | Custom Prisma + oRPC recipe (`5/5` approved, `0` stale): **86/86 endpoints linked** (83 oRPC + 3 TanStack Start), **33 tables / 263 reads / 183 writes**. `trace table:Result --up` reaches **22 oRPC endpoints across 5 workspaces** including `GET /v1/billing/usage`; `trace GET /v1/billing/usage --down` → `handleGetUsage` → `Result`, `Workspace` |

---

## Fixes Verified on Typebot

- `packages/core/src/dup/engine.ts` (`nearScore`): On large functions (15+ statements) with very high AST shape similarity (≥ 0.90), relaxes the token 5-shingle floor from `0.75` to `0.55` (still rejecting lookup tables / string mappers while preventing scattered 1-line edits from dropping 200-line near-copies like `handleSendMessageV1`/`V2`).
- `packages/core/src/rules/audit.ts` (from Sandcastle): Automatically discovers `.agents/skills/good-code/SKILL.md` and 4 other `.agents/skills/*/SKILL.md` files alongside `AGENTS.md`.
- `packages/core/src/review/impact.ts` (from Sandcastle): Excludes 4 test files from `#2667`'s production direct-caller risk count (`14` → `10`).

## Key Verbatim Outputs

```text
Indexed 2463 files in 43099 ms
  symbols:       5495
  function-like: 3220
  edges:         35325
  unresolved:    318
  parse errors:  0
  scip:          2398 documents, 8136 edges, 45736 unmapped, 6752 other references, 0 stale, 4574 overlapping, 1632 member references, 27658 external, 18078 unmodeled, 4484 inferred edges kept (not resolved by the index)
  precise:       ts ok (35503 ms, 8 of 8 shards), 4484 inferred edges kept where the index did not resolve the reference
```

```text
14 groups · 29 functions · 669 duplicate lines · 3 across workspaces
1. [near] 2 functions, 409 lines: keep packages/bot-engine/src/api/legacy/handleSendMessageV1.ts:25 handleSendMessageV1 (In the shared package @typebot.io/bot-engine, exported, called by 0 functions; the other copy can use it.)
   packages/bot-engine/src/api/legacy/handleSendMessageV2.ts:25 handleSendMessageV2 (near 0.92)
```

```text
Instruction files discovered (6):
  .agents/skills/commit/SKILL.md
  .agents/skills/good-code/SKILL.md
  .agents/skills/ui/SKILL.md
  .agents/skills/update-models/SKILL.md
  .agents/skills/web-animation-design/SKILL.md
  AGENTS.md
rules: 192 stale: 1
```

## Additional End-to-End Checks

- **Harness-native `describe` & `overview` (`#745`)**: Claimed 3 functions (`pending`: `2084 -> 2081`), `3/3` accepted (`0` rejected, `0` fallbacks, zero external `claude -p`), workspace overview saved and read back cleanly.
- **Prisma + custom oRPC recipe & vertical trace**: Adopted 5 rules (`prisma-model`: 33 tables, `prisma-read`: 263 emits, `prisma-write`: 183 emits, `orpc-procedure-router`: 83 emits, `orpc-route-endpoint`: 83 emits, with `passthrough: ["input", "output", "use", "errors"]` so `receiver()` stops on `.route({ ... })`); `recipe status` reported `rules: 5 (5 approved, 0 stale, 0 unapproved)` with zero false `match_drop`. All **86/86** endpoints (83 oRPC + 3 TanStack Start) have `handles` edges. `trace "table:Result" --up` resolves cleanly to **22 oRPC HTTP endpoints across 5 workspaces** (`@typebot.io/billing`, `@typebot.io/bot-engine`, `@typebot.io/webhook-block`, `@typebot.io/whatsapp`, `builder`), including `GET /v1/billing/usage`, `POST /stripe/webhook`, `POST /v1/sendMessage`, `POST /v2/sendMessage`, `GET /v1/typebots/{typebotId}/results`, and `DELETE /v1/workspaces/{workspaceId}`. Downward `trace "ep:baptisteArno/typebot.io:@typebot.io/billing:GET /v1/billing/usage" --down` resolves `GET /v1/billing/usage` → `handleGetUsage` (`handles`) → `table:Result` (`reads`) & `table:Workspace` (`reads`) with zero gaps.
- **Bug origin blame flags (`bc6e74554`)**: Confirmed `git blame -w -M -C` (and even `-C -C -C`) attributes `convertFilterToWhereClause.ts:43` to `8b8c30ce57` (the same-day refactor 57 minutes prior), confirming `origin/blame.ts` already uses optimal git blame flags.
- **Live Explorer (`codeplumb map`)**: Started live server on `127.0.0.1:43125` and verified in headless Chromium across `#/project-map`, `#/duplicates` (`14 groups · 29 functions · about 670 duplicated lines`, 3 cross-workspace, including restored Group #1 `handleSendMessageV1`/`V2`), `#/table-usage` (`Tables · prisma` with writer/reader counts such as `ChatSession 17 writers · 7 readers`, `Credentials 13 writers · 12 readers`), and `#/endpoints` with **zero console errors, zero page errors, and zero 4xx/5xx API responses**.
