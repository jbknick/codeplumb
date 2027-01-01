# Better Auth Case Study Verification (Precise Mode)

Run on 2027-01-01 on an arm64 macOS machine (11 cores, 18 GB) against the locally built plugin (`pnpm build` → `plugin/dist/cli.js`), branch `claude/typescript-case-studies-21fcfa` on top of `98d5c6ee`, using the public repository [`better-auth/better-auth`](https://github.com/better-auth/better-auth) at commit `498825473` (8,469 commits, 1,815 indexed files).

**Stack:** TypeScript library monorepo (core, plugins, database adapters, CLI, docs site).

Everything ran live in **precise mode** with an isolated `CODEPLUMB_DATA_DIR` and telemetry off. The clone had no `node_modules`, so references into external packages stay unresolved. "Before" is the build at the moment the problem was found; "after" includes the fixes below.

## Toolchain

| Tool          | Version or state                                           |
| ------------- | ---------------------------------------------------------- |
| Node          | 26.13.0                                                    |
| pnpm          | 10.31.0                                                    |
| Precise index | 2 of 2 TypeScript shards                                   |
| Target repo   | `better-auth/better-auth` @ `498825473` (full git history) |

## Final index

A fresh index into an empty data folder with the finished build:

| Measure                            | Value                       |
| ---------------------------------- | --------------------------- |
| Time                               | 30.9 s                      |
| Peak memory of the largest process | 1.0 GB                      |
| Symbols                            | 6,501 (4,035 function-like) |
| Edges                              | 40,809                      |
| Precise documents and edges        | 1,769 and 14,237            |
| Parse errors                       | 0                           |
| Out of memory                      | No                          |

## Summary: before vs. after

| Feature                    | Before                                           | After                                                          |
| -------------------------- | ------------------------------------------------ | -------------------------------------------------------------- |
| **Endpoints**              | 0 (no built-in adapter for `createAuthEndpoint`) | **261**, 260 with a handler, from a 5-rule recipe              |
| **Edit hook, later edits** | Not measured separately                          | 0.45 s (first edit of a session 0.36 s) against a 1.5 s budget |

## Scores

| Area                  | Score (1-5) | Why                                                                         |
| --------------------- | ----------- | --------------------------------------------------------------------------- |
| Precision and recall  | 4           | All TypeScript files precise, no parse errors; 5 endpoint sites missed.     |
| Vertical completeness | 3           | Endpoints are covered; tables are not visible in the source.                |
| Speed and reliability | 5           | About 25 to 30 s for a full precise index; the edit hook takes about 0.4 s. |
| Actionability         | 4           | Small, correct test selection and exact origin leads.                       |

## Fixes Verified on Better Auth

- `packages/explorer/web/src/canvas/GraphCanvas.tsx`: switching views quickly could throw `Sigma: Container has no width`. 84 fast switches now give 0 page errors.
- `indexer.ts`: a new file is checked within the edit-hook budget.

## Recipe and Traces

The stack is not mapped out of the box. A custom recipe of 5 rules maps 261 endpoints: 216 of 221 `createAuthEndpoint` call sites, and 38 of 38 Next.js `route.ts` handlers. Only 7 endpoints reach a table and only 3 tables exist, because Better Auth builds its tables at run time through its adapters.

## Key Verbatim Outputs

```text
Bug origin for range 3f3a1cf..b7fe063
Likely causes (leads to check, not verdicts)
  1. #5904 feat(prisma): enhance JSON default value handling for arrays and objects in s...
     last wrote 100% of the fixed lines; edited the fixed function generatePrismaSchema
     merged 2025-11-11, 413 days before the fix
```

```text
Tests (safe): 2/503 selected (targeted) — pnpm vitest run 'packages/cli/test/generate.test.ts' 'packages/cli/test/init.test.ts'
```

```text
20 groups · 48 functions · 748 duplicate lines · 7 across workspaces
```

## Additional End-to-End Checks

- **Tests:** 2 of 503 selected for `b7fe06347`.
- **Origin:** `b7fe06347` leads to #5904 (100%); `9b9c91f7f` to #7667 (55%) and #11333 (40%). `origin_explain` rejects an invented cause with `unknown_key` and accepts the full explanation.
- **Rules:** two forbid rules: no `Buffer` (4 hits in 200 commits), `node:` protocol imports (0). `rules_lint` asks for consent before it runs anything.
- **Turn-end check:** the Stop hook blocks once for a planted forbidden call, an undeclared import, an exact copy (with the import line to use) and a new import cycle, then stays silent once everything is reported. `codeplumb check` exits 1 for the first three. A waiver or a baseline added in the same branch does not count.
- **Rule review:** a judgment rule makes the Stop hook ask for a review. A finding with an invented rule id is rejected, a real one is accepted, and the next Stop repeats it until it is fixed or disputed.
- **Config:** a threshold can be set and read back; a value out of range is rejected.
- **Describe and overview:** 3 of 3 descriptions accepted and found by their text; an overview saved and read back.
- **Edit and undo:** the working rows return to 0 and the duplicate totals do not change.
- **Explorer:** every view that applies answers 200 in headless Chromium with no console or page errors; `page-api` answers 404 when opened by URL, because no page rules exist. A second `codeplumb map` for the same repo prints the running URL; for another repo on the same port it exits 1 with `EADDRINUSE`.

## Known Gaps

- 5 of 221 `createAuthEndpoint` sites are not mapped.
- Tables created at run time are not mapped.
- Search joins words with AND, so one wrong word hides a match.
- `health` counts code in `test/` and `e2e/` folders that `duplicates` hides, so their group totals can differ.
