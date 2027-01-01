# Immich Case Study Verification (Precise Mode)

Run on 2027-01-01 on an arm64 macOS machine (11 cores, 18 GB) against the locally built plugin (`pnpm build` → `plugin/dist/cli.js`), branch `claude/typescript-case-studies-21fcfa` on top of `98d5c6ee`, using the public repository [`immich-app/immich`](https://github.com/immich-app/immich) at commit `9fb8ce76f` (12,029 commits, 1,376 indexed files).

**Stack:** NestJS server with Kysely repositories, SvelteKit web app, Rust native code, Python machine learning service, Flutter app.

Everything ran live in **precise mode** (TypeScript 3 of 3 shards and Rust; Python fell back to inferred edges) with an isolated `CODEPLUMB_DATA_DIR` and telemetry off. The clone had no `node_modules`, so references into external packages stay unresolved. "Before" is the build of `98d5c6ee`; "after" is the same commit plus the fixes below. Before-and-after index times mix first and warm runs and are not a speed comparison.

## Toolchain

| Tool             | Version or state                                     |
| ---------------- | ---------------------------------------------------- |
| Node             | 26.13.0                                              |
| pnpm             | 10.31.0                                              |
| Precise indexers | `scip-typescript`, the Rust indexer                  |
| `scip-python`    | **Not installed**, so Python has inferred edges only |
| Target repo      | `immich-app/immich` @ `9fb8ce76f` (full git history) |

## Summary: before vs. after

| Feature                                         | Before (`98d5c6ee`)                                                             | After                                                                                                                                |
| ----------------------------------------------- | ------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| **Precise index**                               | 93.2 s, 40,780 edges, 9,541 SCIP edges                                          | 40.6 to 46.2 s, **52,164 edges, 27,539 SCIP edges**, 0 stale, 3 Rust parse errors                                                    |
| **Operations of the repo's OpenAPI spec found** | 259 of 303                                                                      | **302 of 302** (the two rows come from two versions of the counting script, hence 303 and 302); part of the gain is a refined recipe |
| **Endpoints that reach a table**                | 0 of 321                                                                        | **278 of 321**                                                                                                                       |
| **Switching branch and back**                   | SCIP edges fell 27,539 to 22,105 and stayed there; `heal` said `Healed 0 files` | 27,539, 27,528, **27,539**                                                                                                           |
| **Test command**                                | `node --test ...`                                                               | `vitest --config test/vitest.config.mjs`                                                                                             |
| **Edit hook with an adopted recipe**            | 1.2 s                                                                           | 0.6 s, within the 1.5 s budget                                                                                                       |

## Scores

| Area                  | Score (1-5) | Why                                                                                         |
| --------------------- | ----------- | ------------------------------------------------------------------------------------------- |
| Precision and recall  | 4           | Every operation in the OpenAPI spec is found. Python is inferred only.                      |
| Vertical completeness | 4           | NestJS controller to Kysely table works for 87% of endpoints. Svelte pages are not covered. |
| Speed and reliability | 4           | About 45 s for a precise index of two languages, and hooks fit the budget.                  |
| Actionability         | 4           | Origin and a backtested rule both pointed at real changes.                                  |

## Fixes Verified on Immich

- `recipe/helpers/const-strings.ts`: controller prefixes given as enum members resolve.
- `scip/plan-ts.ts`: a monorepo with no root `tsconfig.json` uses each package's own `paths`.
- `scip/run.ts`, `scip/map.ts`: staleness is judged by content hash instead of modification time, so a file that a branch switch touched but did not change keeps its precise edges.
- `rules/audit.ts`: 5 stale references flagged. Across openstatus, documenso and Immich the count fell from 34 to 10.
- `tests/select.ts`: the command uses the runner and config of the test's own package.

## Recipe and Traces

Custom recipe of 8 rules: 321 endpoints, all with a handler, and 72 tables. Trace labels must match exactly, so `:id` and `{id}` are different labels.

## Key Verbatim Outputs

```text
Indexed 1376 files in 40552 ms
  symbols:       8945
  function-like: 6237
  edges:         52164
  parse errors:  3
  scip:          1333 documents, 27539 edges, 0 stale
  precise:       python missing (4 ms)
  precise:       rust ok (19227 ms)
  precise:       ts ok (12553 ms, 3 of 3 shards)
```

```text
17 groups · 40 functions · 514 duplicate lines · 0 across workspaces
1. [near] 4 functions, 224 lines: keep server/src/services/sync.service.ts:738 SyncService.syncAlbumToAssetsV1
```

(`scip` line shortened.)

## Additional End-to-End Checks

- **Review:** `bd79aa9af` low risk (4/100), 2 direct callers. **Tests:** 191 of 376 selected (`targeted`).
- **Origin:** `bd79aa9af` leads to #32812 (100%); `23eb00fd7` to #18836 (54%). Invented and incomplete explanations are rejected.
- **Rules:** a "no HTTP errors in repositories" rule had 1 hit in 200 commits, a real one: `apprise.repository.ts:140` in `bd8bb8ae`. Forbid rules do not read `.svelte` files; the output says 62 were not checked.
- **Check:** finds all four planted problems. Baseline: 8 cycles, 63 duplicates.
- **Turn-end checks:** Stop blocks with reasons on planted problems.
- **Describe and overview:** 3 of 3 accepted and found by description text; overview saved and read back.
- **Explorer:** every view that applies to the repo answered 200 in headless Chromium. `page-api` is disabled (greyed out in the sidebar, 404 when opened by URL) because the index has no page routes. `map-3d` was only smoke-tested. A second `codeplumb map --port 43124` on a repo already being served exits 1: `Explorer is already running on port 43123 (requested port 43124); stop it or omit --port to reuse it`.
- **Explorer page error seen once:** `Sigma: Container has no width` while switching from Feature slices to the 3D map with three servers under load. Fixed in `GraphCanvas.tsx`: a canvas built before it has a width is now fitted when it gets one (84 fast view switches on Better Auth, 0 page errors).
- **Team and CI suites (not repo-specific):** `action/` and `packages/protocol/` 1,227 of 1,227; `packages/core/src/team/` and `packages/explorer/server/team.test.ts` 652 of 652.

## Known Gaps

- Python needs `scip-python` for precise edges. Svelte pages are not in the graph.
- At 683 nodes the API → tables canvas is a narrow strip that cannot be read without zooming or filtering.
