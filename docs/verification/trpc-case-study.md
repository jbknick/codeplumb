# tRPC Case Study Verification (Precise Mode)

Run on 2027-01-01 on an arm64 macOS machine (11 cores, 18 GB) against the locally built plugin (`pnpm build` → `plugin/dist/cli.js`), branch `claude/typescript-case-studies-21fcfa` on top of `98d5c6ee`, using the public repository [`trpc/trpc`](https://github.com/trpc/trpc) at commit `a2e9af9e1` (5,436 commits, 1,287 indexed files).

**Stack:** TypeScript library monorepo (server, client, React Query and TanStack adapters, OpenAPI) with about 30 example apps.

Everything ran live in **precise mode** with an isolated `CODEPLUMB_DATA_DIR` and telemetry off. The clone had no `node_modules`, so references into external packages stay unresolved. "Before" is the build at the moment the problem was found; "after" includes the fixes below.

## Toolchain

| Tool          | Version or state                             |
| ------------- | -------------------------------------------- |
| Node          | 26.13.0                                      |
| pnpm          | 10.31.0                                      |
| Precise index | 2 of 2 TypeScript shards                     |
| Target repo   | `trpc/trpc` @ `a2e9af9e1` (full git history) |

## Final index

A fresh index into an empty data folder with the finished build:

| Measure                            | Value                       |
| ---------------------------------- | --------------------------- |
| Time                               | 11.9 s                      |
| Peak memory of the largest process | 0.6 GB                      |
| Symbols                            | 4,433 (2,315 function-like) |
| Edges                              | 27,326                      |
| Precise documents and edges        | 1,243 and 12,220            |
| Parse errors                       | 0                           |
| Out of memory                      | No                          |

## Summary: before vs. after

| Feature                          | Before                                                                       | After                                                          |
| -------------------------------- | ---------------------------------------------------------------------------- | -------------------------------------------------------------- |
| **Stale instruction references** | 6 flagged; 2 were `pnpm vitest`, which runs a declared dependency            | 0 flagged; the rest named a gitignored cache folder            |
| **Endpoints with a handler**     | 5 of 30                                                                      | **26 of 30**                                                   |
| **Tables of the example apps**   | 3: the `Post` models of two apps were merged into a third app's `post` table | **5**, each read and write on its own app's table              |
| **Edit hook, later edits**       | Not measured separately                                                      | 0.24 s (first edit of a session 0.23 s) against a 1.5 s budget |

## Scores

| Area                  | Score (1-5) | Why                                                                                                                      |
| --------------------- | ----------- | ------------------------------------------------------------------------------------------------------------------------ |
| Precision and recall  | 4           | All 1,243 files have a precise document and there are no parse errors.                                                   |
| Vertical completeness | 2           | The HTTP endpoints, pages and tables of the example apps are mapped. Procedures are not, so no endpoint reaches a table. |
| Speed and reliability | 5           | About 14 s for a full precise index; the edit hook takes about 0.3 s.                                                    |
| Actionability         | 3           | Origin and review are useful. Test selection is broad: one barrel file pulls in 291 of 343 test files.                   |

## Fixes Verified on tRPC

- `rules/audit.ts`: `pnpm vitest` no longer counts as a missing script when `vitest` is a declared dependency.
- `indexer.ts`: an edit no longer drops the file's untouched functions from their duplicate groups (5 groups fell to 4 before, now 5 throughout).

- `recipe/data-access.ts`: a model that unrelated workspaces each declare is a table of each, and a read goes to the table of its own workspace.
- `recipe/engine.ts`: `export { handler as GET }` is followed to `handler`.

## Recipe and Traces

A custom recipe of 17 rules maps the example apps and the documentation site: 30 endpoints (Next.js, Express and Fastify, among them every mounted tRPC handler), 25 TanStack routes, and 5 Prisma and Drizzle tables with 21 reads and writes. The 4 endpoints without a handler get it from an external library. Recipe rules cannot describe a tRPC procedure, so a trace stops at the handler. `init` also proposed 53 area rules, 44 of them high confidence.

## Key Verbatim Outputs

```text
Bug origin for range f2e5b84..baab7aa
Fixed 1 function in 1 file; blame covers 1 of 1 changed line.
Likely causes (leads to check, not verdicts)
  1. #5864 fix(app dir): improve `formDataToObject`
     last wrote 100% of the fixed lines; edited the fixed function formDataToObject
```

```text
Review baab7aa23^...baab7aa23: 2 file(s), 1 symbol change(s) (1 modified)
Risk: low (11/100)
  +6 3 direct callers
  +5 1 boundary crossings
```

```text
5 groups · 10 functions · 72 duplicate lines · 3 across workspaces
```

## Additional End-to-End Checks

- **Tests:** 291 of 343 selected for `baab7aa23`, through the `unstable-core-do-not-import.ts` barrel.
- **Origin:** `baab7aa23` leads to #5864 (100% of the fixed lines); `a2e9af9e1` to #7283 (48%) and #7231 (31%). `origin_explain` rejects an invented cause with `unknown_key` and accepts the full explanation.
- **Rules:** two forbid rules (no default export, no `@ts-ignore`), 0 hits in 200 commits. `rules_lint` asks for consent before it runs anything.
- **Turn-end check:** the Stop hook blocks once for a planted forbidden call, an undeclared import, an exact copy (with the import line to use) and a new import cycle, then stays silent once everything is reported. `codeplumb check` exits 1 for the first three. A waiver or a baseline added in the same branch does not count.
- **Rule review:** a judgment rule makes the Stop hook ask for a review. A finding with an invented rule id is rejected, a real one is accepted, and the next Stop repeats it until it is fixed or disputed.
- **Config:** a threshold can be set and read back; a value out of range is rejected.
- **Describe and overview:** 3 of 3 descriptions accepted and found by their text; an overview saved and read back.
- **Edit and undo:** the working rows return to 0 and the duplicate totals do not change.
- **Explorer:** every view that applies answers 200 in headless Chromium with no console or page errors; `table-usage`, `api-tables` and `feature-path` open but are empty, because no endpoint reaches a table. A second `codeplumb map` for the same repo prints the running URL; for another repo on the same port it exits 1 with `EADDRINUSE`.

## Known Gaps

- tRPC procedures are not mapped, so traces do not get from an endpoint to a table.
- The Drizzle tables lose the prefix that `pgTableCreator` adds at run time (`post` is `sse-chat_post`).
- `codeplumb recipe check` in a repo with no recipe says `cannot read .codeplumb/recipe.json` and exits 1. Correct, but it could say that none exists yet.
- Search joins words with AND, so one wrong word hides a match.
- `health` counts code in `test/` and `e2e/` folders that `duplicates` hides, so their group totals can differ.
