# openstatus Case Study Verification (Precise Mode)

Run on 2027-01-01 on an arm64 macOS machine (11 cores, 18 GB) against the locally built plugin (`pnpm build` → `plugin/dist/cli.js`), branch `claude/typescript-case-studies-21fcfa` on top of `98d5c6ee`, using the public repository [`openstatusHQ/openstatus`](https://github.com/openstatusHQ/openstatus) at commit `4c9c2c466` (2,963 commits, 4,090 indexed files).

**Stack:** TypeScript monorepo (Next.js, Hono, tRPC, ConnectRPC, Drizzle) with Go services.

Everything ran live in **precise mode** (TypeScript 5 of 5 shards, Go 5 of 5) with an isolated `CODEPLUMB_DATA_DIR` and telemetry off. The clone had no `node_modules`, so references into external packages stay unresolved. "Before" is the build of `98d5c6ee`; "after" is the same commit plus the fixes below. Before-and-after index times mix first and warm runs and are not a speed comparison.

## Toolchain

| Tool             | Version or state                                           |
| ---------------- | ---------------------------------------------------------- |
| Node             | 26.13.0                                                    |
| pnpm             | 10.31.0                                                    |
| Precise indexers | `scip-typescript`, `scip-go`                               |
| Target repo      | `openstatusHQ/openstatus` @ `4c9c2c466` (full git history) |

## Summary: before vs. after

| Feature                              | Before (`98d5c6ee`)                                            | After                                                                        |
| ------------------------------------ | -------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| **Precise index**                    | 77.8 s, 93,210 edges, 25,897 SCIP edges                        | 42.5 to 50.4 s, **94,487 edges, 32,991 SCIP edges**, 0 parse errors, 0 stale |
| **SQL sites found by the probes**    | 134, including Tailwind `truncate` classes and Markdown prose  | 91; 4 prose false positives remain                                           |
| **Template rules `init` proposes**   | 15                                                             | 19                                                                           |
| **Stale instruction references**     | False positives on folder-relative paths and package scripts   | 3 flagged; 2 are noise (output files)                                        |
| **Test command**                     | `node --test ...`, which the repo does not use                 | The Vitest command of each package                                           |
| **Duplicates after an edit**         | 44 groups (rows left by earlier edits hid 568 unchanged files) | **55 groups**, unchanged by edit, undo, new file and delete                  |
| **Edit hook with an adopted recipe** | 6.8 s                                                          | **0.27 s** against a 1.5 s budget                                            |

## Scores

| Area                  | Score (1-5) | Why                                                                                                                                |
| --------------------- | ----------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| Precision and recall  | 4           | Precise edges for both languages; the v1 API spec matches 39 of 39 operations. Four SQL false positives remain.                    |
| Vertical completeness | 3           | 174 endpoints and 77 tables, but only 88 endpoints reach a table. About 250 tRPC procedures and all 116 Next.js pages are missing. |
| Speed and reliability | 4           | Indexing is fast with no out-of-memory failure, and hooks take about 0.3 s.                                                        |
| Actionability         | 4           | Review, tests, origin and duplicates give usable answers.                                                                          |

## Fixes Verified on openstatus

- `recipe/helpers/sql-text.ts`, `recipe/probes.ts`: CSS class lists and Markdown are no longer read as SQL.
- `recipe/gate.ts`, `recipe/engine.ts`: file-route rules get credit for their endpoints, and yield no longer counts merged edges or test files.
- `tests/select.ts`: the runner is chosen for each test file from the nearest `package.json`.
- `recipe/required-words.ts`: a rule is skipped for a file that lacks its literal words. Checked against the full matcher on about 92,000 file and rule pairs over the three study repos: no match lost.
- `indexer.ts`, `heal/index.ts`: in a repo over 300 files the edit hook no longer runs the framework adapters, and a new file takes the same fast path.
- `recipe/promote.ts`, `recipe/drift.ts`: 25 of 27 healthy rules were reported stale, because matches in test files counted as evidence and an edit hook stored partial counts. Now 0.
- `indexer.ts`, `heal/index.ts`: an edit no longer rewrites unchanged files with fewer edges (numbers in the documenso study).

## Recipe and Traces

Works partly out of the box; the rest came from a custom recipe of 27 rules: 174 endpoints (169 with a handler), 77 tables. 88 of 174 endpoints reach a table. tRPC procedures cannot be expressed as recipe rules today. No page rule was written, so the Pages view is empty, and it shows a blank canvas with no explanation.

## Key Verbatim Outputs

```text
Review 068852d40^...068852d40: 37 file(s), 50 symbol change(s) (12 added, 34 modified, 4 removed)
Risk: high (90/100)
  +30 signature changed on an exported symbol
  +20 246 direct callers
  +20 36 boundary crossings
```

```text
55 groups · 147 functions · 3117 duplicate lines · 20 across workspaces
1. [near] 6 functions, 1066 lines: keep apps/dashboard/src/components/forms/notifications/form-discord.tsx:43 FormDiscord
```

```text
Bug origin for range 3cc778c..41f0cf3
Likely causes (leads to check, not verdicts)
  1. #1933
     last wrote 100% of the fixed lines; edited the fixed function createStatuspageClient
     merged 2026-03-12, 293 days before the fix
```

## Additional End-to-End Checks

- **Tests:** 342 of 766 selected for `068852d40` (`surgical_package`, widened because of a dynamic import).
- **Origin:** `068852d40` leads to #3067 (53%), then #3278; `41f0cf3f3` to #1933 (100%). `origin_explain` rejects an invented `pr:999999` with `unknown_key` and accepts the real cause.
- **Check:** finds a planted suppression, undeclared import, exact duplicate and import cycle. Baseline: 21 cycles, 248 duplicates.
- **Rules:** two backtested forbid rules, 0 hits in 200 commits.
- **Describe and overview:** 3 of 3 accepted and found by description text; overview saved and read back.
- **Hooks:** Stop blocks once for a planted forbidden call, an undeclared import, an exact copy and a new import cycle, then stays silent.
- **Explorer:** every view that applies to the repo answered 200 in headless Chromium. `page-api` is disabled (greyed out in the sidebar, 404 when opened by URL) because the index has no page routes. `map-3d` was only smoke-tested. A second `codeplumb map --port 43124` on a repo already being served exits 1: `Explorer is already running on port 43123 (requested port 43124); stop it or omit --port to reuse it`.
- **Team and CI suites (not repo-specific):** `action/` and `packages/protocol/` 1,227 of 1,227; `packages/core/src/team/` and `packages/explorer/server/team.test.ts` 652 of 652.

## Known Gaps

- tRPC procedures, Next.js pages and the 4 SQL false positives above.
- Search joins words with AND, so "create a user account" misses `createUser`.
