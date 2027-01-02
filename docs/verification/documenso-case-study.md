# documenso Case Study Verification (Precise Mode)

Run on 2027-01-01 on an arm64 macOS machine (11 cores, 18 GB) against the locally built plugin (`pnpm build` → `plugin/dist/cli.js`), branch `claude/typescript-case-studies-21fcfa` on top of `98d5c6ee`, using the public repository [`documenso/documenso`](https://github.com/documenso/documenso) at commit `1af80278` (4,287 commits, 2,505 indexed files).

**Stack:** TypeScript monorepo (React Router on Hono, tRPC, ts-rest, Prisma and Kysely).

Everything ran live in **precise mode** (TypeScript, 3 of 3 shards) with an isolated `CODEPLUMB_DATA_DIR` and telemetry off. The clone had no `node_modules`, so references into external packages stay unresolved. "Before" is the build of `98d5c6ee`; "after" is the same commit plus the fixes below. Before-and-after index times mix first and warm runs and are not a speed comparison.

## Toolchain

| Tool            | Version or state                                      |
| --------------- | ----------------------------------------------------- |
| Node            | 26.13.0                                               |
| pnpm            | 10.31.0                                               |
| Precise indexer | `scip-typescript`                                     |
| Target repo     | `documenso/documenso` @ `1af80278` (full git history) |

## Summary: before vs. after

| Feature                              | Before (`98d5c6ee`)                                                                                                    | After                                                                        |
| ------------------------------------ | ---------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| **Precise index**                    | 18.6 s, 56,452 edges, 11,276 SCIP edges                                                                                | 23.1 to 30.7 s, **58,188 edges, 12,737 SCIP edges**, 0 parse errors, 0 stale |
| **Endpoints**                        | Routers exported as `default` lost their mount prefix                                                                  | 103 endpoints, 102 with a handler                                            |
| **One edit to one file**             | 1,231 unchanged files rewritten, **3,704 `calls` and 2,445 `renders` edges lost**; duplicates fell from 27 groups to 9 | 8 unchanged files gain one extra inferred edge, none lose any; **27 groups** |
| **Test command**                     | `node --test` on Playwright specs                                                                                      | `npx playwright test` with the package's config                              |
| **Edit hook with an adopted recipe** | 3.0 s                                                                                                                  | 0.55 to 0.7 s, within the 1.5 s budget                                       |

## Scores

| Area                  | Score (1-5) | Why                                                                                             |
| --------------------- | ----------- | ----------------------------------------------------------------------------------------------- |
| Precision and recall  | 4           | 58 tables match the 58 Prisma models, and edits no longer erode the graph.                      |
| Vertical completeness | 3           | All Hono endpoints are mapped, but 226 files of tRPC routes and the React Router pages are not. |
| Speed and reliability | 4           | Full precise index in about 30 s. The edit hook fits its budget.                                |
| Actionability         | 4           | Origin, duplicates and the turn-end checks gave correct, specific results.                      |

## Fixes Verified on documenso

- `indexer.ts`: the fast path after an edit kept only SCIP edges of a file it re-resolved and dropped the inferred and `similar_to` edges stored beside them. It now keeps both.
- `heal/index.ts`: working rows that differ only in their edges are dropped once the tree is clean, so indexes damaged by the old behavior repair themselves.
- `adapters/hono.ts`: `export default route` routers keep the prefix they are mounted under.
- `indexer.ts`, `heal/index.ts`: in a repo over 300 files the edit hook no longer runs the framework adapters; the next refresh does.
- `recipe/promote.ts`, `recipe/drift.ts`: one of 13 rules was reported stale because its matches in test files counted as evidence. Now 0. A lock written before this fix keeps its old numbers until the recipe is adopted again.
- `tests/select.ts`: Playwright specs get a Playwright command.
- `rules/audit.ts`: 2 stale references are flagged, both paths given relative to another folder.

## Recipe and Traces

Custom recipe of 14 rules: 103 endpoints, 58 tables. 58 of 103 endpoints reach a table within 7 hops. tRPC procedures cannot be expressed as recipe rules today, and no page rule was written, so the Pages view is empty.

## Key Verbatim Outputs

```text
Indexed 2505 files in 28942 ms
  symbols:       8323
  function-like: 3778
  edges:         58192
  parse errors:  0
  precise:       ts ok (14356 ms, 3 of 3 shards), 9584 inferred edges kept where the index did not resolve the reference
```

The same edit, undone afterwards:

```text
clean: working rows 0; 27 groups · 61 functions · 2151 duplicate lines · 1 across workspaces
after edit hook: working rows 9, really different 1; 27 groups · 61 functions · 2151 duplicate lines
edit undone, then heal: working rows 0; 27 groups · 61 functions · 2151 duplicate lines
```

```text
CodePlumb rule review aac1de5aca51947b: run the codeplumb:rule-reviewer agent (haiku) with review id aac1de5aca51947b, then fix every finding it reports before finishing.
```

## Additional End-to-End Checks

- **Review:** `1af80278` low risk (22/100), 1 direct caller. **Tests:** 41 of 251 selected (`targeted`).
- **Origin:** `1af80278` leads to `383b5f7` (100%); `b5d70eef` to #2006 (100%). An invented key is rejected, and so is an explanation that leaves out a likely cause (`likely_missing`).
- **Rules:** `no-tautology` 0 hits, `no-classes` 3 hits in 2 of 200 commits.
- **Turn-end checks:** Stop blocks with reasons on a planted suppression, cycle and duplicate, and stays silent on the second re-prompt. With a judgment rule it blocks with a review id; `review_claim` returns the diff and rule, and refuses a made-up id.
- **Check:** baseline 34 cycles, 88 duplicates; waivers over 120 days are refused with exit 2.
- **Describe and overview:** 3 of 3 accepted and found by description text; overview saved and read back.
- **Explorer:** every view that applies to the repo answered 200 in headless Chromium. `page-api` is disabled (grayed out in the sidebar, 404 when opened by URL) because the index has no page routes. `map-3d` was only smoke-tested. A second `codeplumb map --port 43124` on a repo already being served exits 1: `Explorer is already running on port 43123 (requested port 43124); stop it or omit --port to reuse it`.
- **Team and CI suites (not repo-specific):** `action/` and `packages/protocol/` 1,227 of 1,227; `packages/core/src/team/` and `packages/explorer/server/team.test.ts` 652 of 652.

## Known Gaps

- tRPC procedures and React Router pages are not in the graph.
- While a file is being edited, a few of its importers can show an inferred call that the precise index had ruled out. It goes away when the change is committed or undone.
