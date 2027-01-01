# Inbox Zero Case Study Verification (Precise Mode)

Run on 2027-01-01 on an arm64 macOS machine (11 cores, 18 GB) against the locally built plugin (`pnpm build` → `plugin/dist/cli.js`), branch `claude/typescript-case-studies-21fcfa` on top of `98d5c6ee`, using the public repository [`elie222/inbox-zero`](https://github.com/elie222/inbox-zero) at commit `1eff924b4` (12,164 commits, 4,360 indexed files).

**Stack:** Next.js App Router application with Prisma, plus mail-engine, desktop and worker packages.

Everything ran live in **precise mode** with an isolated `CODEPLUMB_DATA_DIR` and telemetry off. The clone had no `node_modules`, so references into external packages stay unresolved. "Before" is the build at the moment the problem was found; "after" includes the fixes below.

## Toolchain

| Tool          | Version or state                                      |
| ------------- | ----------------------------------------------------- |
| Node          | 26.13.0                                               |
| pnpm          | 10.31.0                                               |
| Precise index | 5 of 5 TypeScript shards                              |
| Target repo   | `elie222/inbox-zero` @ `1eff924b4` (full git history) |

## Final index

A fresh index into an empty data folder with the finished build:

| Measure                            | Value                         |
| ---------------------------------- | ----------------------------- |
| Time                               | 58.2 s                        |
| Peak memory of the largest process | 1.5 GB                        |
| Symbols                            | 16,400 (11,759 function-like) |
| Edges                              | 97,585                        |
| Precise documents and edges        | 4,347 and 44,193              |
| Parse errors                       | 0                             |
| Out of memory                      | No                            |

## Summary: before vs. after

| Feature                          | Before                                                            | After                                                          |
| -------------------------------- | ----------------------------------------------------------------- | -------------------------------------------------------------- |
| **New file in the edit hook**    | Cut off at about 1.7 s with no findings (7.1 s without the limit) | **0.39 s**, findings shown                                     |
| **Rules wrongly reported stale** | 1 of 6                                                            | 0 of 6                                                         |
| **Edit hook, later edits**       | Not measured separately                                           | 0.39 s (first edit of a session 0.39 s) against a 1.5 s budget |

## Scores

| Area                  | Score (1-5) | Why                                                                                                                       |
| --------------------- | ----------- | ------------------------------------------------------------------------------------------------------------------------- |
| Precision and recall  | 4           | All five shards precise, no parse errors, every route handler found.                                                      |
| Vertical completeness | 4           | Every route handler and table is mapped, and two thirds of the endpoints reach a table. Pages and server actions are not. |
| Speed and reliability | 4           | About 45 to 60 s for a full precise index; hooks stay within budget.                                                      |
| Actionability         | 4           | Targeted test selection, with the command that runs in the right package.                                                 |

## Fixes Verified on Inbox Zero

- `indexer.ts`, `heal/index.ts`: in a repo over 300 files an edit hook no longer runs the framework adapters, and a new file takes the same fast path. The next refresh does the full work.
- `recipe/promote.ts`, `recipe/drift.ts`: matches in test files no longer make a healthy rule look stale.

## Recipe and Traces

The stack is not mapped out of the box. A custom recipe of 6 rules maps 396 of 396 `route.ts` handlers (393 with a handler function) and 141 Prisma tables; 268 endpoints reach a table.

## Key Verbatim Outputs

```text
Review c67e432e6^...c67e432e6: 6 file(s), 12 symbol change(s) (1 added, 11 modified)
Risk: low (26/100)
  +16 8 direct callers
  +10 changed function with complexity above 15 (23)
```

```text
Bug origin for range 024b247..c67e432
  1. #4581 assistant: Add a bulk inbox action tool for large cleanups
     last wrote 61% of the fixed lines; edited the fixed function completeJob
     merged 2026-11-12, 39 days before the fix
```

```text
19 groups · 40 functions · 393 duplicate lines · 4 across workspaces
```

## Additional End-to-End Checks

- **Tests:** 32 of 1,571 selected for `c67e432e6`.
- **Origin:** `c67e432e6` leads to #4581 (61%); `024b24770` to #3915 (57%). `origin_explain` rejects an invented cause with `unknown_key` and accepts the full explanation.
- **Rules:** two forbid rules: no `any` in server actions (4 hits in 3 of 200 commits), no `console` (0). `rules_lint` asks for consent before it runs anything.
- **Turn-end check:** the Stop hook blocks once for a planted forbidden call, an undeclared import, an exact copy (with the import line to use) and a new import cycle, then stays silent once everything is reported. `codeplumb check` exits 1 for the first three. A waiver or a baseline added in the same branch does not count.
- **Rule review:** a judgment rule makes the Stop hook ask for a review. A finding with an invented rule id is rejected, a real one is accepted, and the next Stop repeats it until it is fixed or disputed.
- **Config:** a threshold can be set and read back; a value out of range is rejected.
- **Describe and overview:** 3 of 3 descriptions accepted and found by their text; an overview saved and read back.
- **Edit and undo:** the working rows return to 0 and the duplicate totals do not change.
- **Explorer:** every view that applies answers 200 in headless Chromium with no console or page errors; `page-api` answers 404 when opened by URL, because no page rules exist. A second `codeplumb map` for the same repo prints the running URL; for another repo on the same port it exits 1 with `EADDRINUSE`.

## Known Gaps

- 110 Next.js pages and the server actions are not mapped.
- 6 instruction references are flagged as stale; `automation/changelog` is a branch name, and the two `example*.ts` names and two `agent-browser` config files are examples.
- Search joins words with AND, so one wrong word hides a match.
- `health` counts code in `test/` and `e2e/` folders that `duplicates` hides, so their group totals can differ.
