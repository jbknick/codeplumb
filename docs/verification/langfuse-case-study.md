# Langfuse Case Study Verification (Precise Mode)

Run on 2027-01-01 on an arm64 macOS machine (11 cores, 18 GB) against the locally built plugin (`pnpm build` → `plugin/dist/cli.js`), branch `claude/typescript-case-studies-21fcfa` on top of `98d5c6ee`, using the public repository [`langfuse/langfuse`](https://github.com/langfuse/langfuse) at commit `e83606d00` (12,932 commits, 9,060 indexed files).

**Stack:** Next.js application (mostly `pages/api`) and worker with Prisma, ClickHouse and tRPC, plus some Rust and Go.

Everything ran live in **precise mode** with an isolated `CODEPLUMB_DATA_DIR` and telemetry off. The clone had no `node_modules`, so references into external packages stay unresolved. "Before" is the build at the moment the problem was found; "after" includes the fixes below.

## Toolchain

| Tool          | Version or state                                     |
| ------------- | ---------------------------------------------------- |
| Node          | 26.13.0                                              |
| pnpm          | 10.31.0                                              |
| Precise index | 3 of 3 TypeScript shards, Rust 5 of 5, Go            |
| Target repo   | `langfuse/langfuse` @ `e83606d00` (full git history) |

## Final index

A fresh index into an empty data folder with the finished build:

| Measure                            | Value                         |
| ---------------------------------- | ----------------------------- |
| Time                               | 242.9 s                       |
| Peak memory of the largest process | 2.0 GB                        |
| Symbols                            | 40,231 (25,021 function-like) |
| Edges                              | 235,138                       |
| Precise documents and edges        | 9,040 and 103,656             |
| Parse errors                       | 11                            |
| Out of memory                      | No                            |

## Summary: before vs. after

| Feature                          | Before                                                                                 | After                                                                    |
| -------------------------------- | -------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| **Precise index**                | TypeScript 2 of 3 shards, 5,039 precise documents, 65,638 precise edges, 225,993 edges | **3 of 3 shards, 9,040 documents, 103,656 precise edges, 235,138 edges** |
| **Explorer `api-tables` view**   | 9.6 s                                                                                  | **0.8 s**                                                                |
| **`codeplumb_conventions`**      | 10.5 to 13.8 s                                                                         | 6.8 to 7.9 s                                                             |
| **Rules wrongly reported stale** | 2 of 8                                                                                 | 0 of 8                                                                   |
| **New file in the edit hook**    | Cut off at about 1.7 s, no findings                                                    | **0.45 s**, findings shown                                               |
| **Edit hook, later edits**       | Not measured separately                                                                | 0.44 s (first edit of a session 0.45 s) against a 1.5 s budget           |

## Scores

| Area                  | Score (1-5) | Why                                                                                                            |
| --------------------- | ----------- | -------------------------------------------------------------------------------------------------------------- |
| Precision and recall  | 4           | All three languages precise after the shard fix; 11 parse errors, all in Rust files.                           |
| Vertical completeness | 3           | The REST API is mapped down to the tables. Langfuse serves its own UI over tRPC, and those procedures are not. |
| Speed and reliability | 4           | About 3 to 4 minutes for a full index. Edit hooks take about a third of their 1.5 s budget.                    |
| Actionability         | 4           | One test selected out of 1,534 for a one-function fix, and the right one.                                      |

## Fixes Verified on Langfuse

- `scip/plan-ts.ts`: files TypeScript leaves out of a shard for their size are listed explicitly, so the third shard completes.
- `recipe/helpers/fs-routes.ts`, `recipe/schema.ts`: a Next.js app in a subfolder with its own `package.json`, and a `next-pages-api` route convention.
- `recipe/helpers/sql-text.ts`: prose is no longer read as SQL tables.
- `trace.ts`, `store/snapshot.ts`: the trace index is built once per snapshot instead of once per endpoint.
- `store/repo.ts`, `recipe/detect.ts`: `conventions` loads only the edges it uses.
- `workspace/dirs.ts`, `dup/engine.ts`, `store/schema.ts`: folders are read once per run, duplicates are compared within one language, and a new index on edges finds the importers of a file (2.0 s to 0.006 s when the database is not in memory).

## Recipe and Traces

The stack is not mapped out of the box. A custom recipe of 8 rules maps 201 endpoints, all with a handler: 145 of 146 files in `pages/api` (the other one is the tRPC entry point) and 5 of 5 `route.ts` handlers. 181 of 201 reach one of 116 tables.

## Key Verbatim Outputs

```text
Review aede93779^...aede93779: 2 file(s), 10 symbol change(s) (9 added, 1 modified)
Risk: low (24/100)
  +4 2 direct callers
  +10 changed function with complexity above 15 (40)
```

```text
Bug origin for range 3182eeb..aede937
  1. #14979 refactor(llm): make AI SDK the sole completion runtime
     last wrote 56% of the fixed lines; edited the fixed function chatCompletionHandler
     merged 2026-07-14, 169 days before the fix
```

```text
63 groups · 144 functions · 3169 duplicate lines · 5 across workspaces
```

## Additional End-to-End Checks

- **Tests:** 1 of 1,534 selected for `aede93779`.
- **Origin:** `aede93779` leads to #14979 (56%) and #12894 (44%); `0a3227551` to #17740 (80%). `origin_explain` rejects an invented cause with `unknown_key` and accepts the full explanation.
- **Rules:** two forbid rules: no `eslint-disable` (10 hits in 3 of 200 commits), no `console` (0). `rules_lint` asks for consent before it runs anything.
- **Turn-end check:** the Stop hook blocks once for a planted forbidden call, an undeclared import, an exact copy (with the import line to use) and a new import cycle, then stays silent once everything is reported. `codeplumb check` exits 1 for the first three. A waiver or a baseline added in the same branch does not count.
- **Rule review:** a judgment rule makes the Stop hook ask for a review. A finding with an invented rule id is rejected, a real one is accepted, and the next Stop repeats it until it is fixed or disputed.
- **Config:** a threshold can be set and read back; a value out of range is rejected.
- **Describe and overview:** 3 of 3 descriptions accepted and found by their text; an overview saved and read back.
- **Edit and undo:** the working rows return to 0 and the duplicate totals do not change.
- **Explorer:** every view that applies answers 200 in headless Chromium with no console or page errors; `page-api` answers 404 when opened by URL, because no page rules exist. A second `codeplumb map` for the same repo prints the running URL; for another repo on the same port it exits 1 with `EADDRINUSE`.

## Known Gaps

- Several hundred tRPC procedures are not mapped.
- One file over 1 MB is skipped.
- 7 instruction references are flagged as stale. Real: `packages/shared/src/server/queues` is now a file, `queues.ts`. Noise: a time zone (`Europe/Berlin`), a branch name and naming examples.
- Search joins words with AND, so one wrong word hides a match.
- `health` counts code in `test/` and `e2e/` folders that `duplicates` hides, so their group totals can differ.
