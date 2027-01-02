# Aspire Case Study Verification (Precise Mode)

Run on 2027-01-01 on an arm64 macOS machine (11 cores, 18 GB) against the locally built plugin (`pnpm build` → `plugin/dist/cli.js`), branch `claude/typescript-case-studies-21fcfa` on top of `98d5c6ee`, using the public repository [`dotnet/aspire`](https://github.com/dotnet/aspire) at commit `b693ef67a` (9,855 commits, 8,156 indexed files).

**Stack:** C# hosting libraries, dashboard and CLI, with a VS Code extension in TypeScript and sample apps in TypeScript, JavaScript, Go, Java, Python and Rust. This study works on the extension.

Everything ran live in **precise mode** with an isolated `CODEPLUMB_DATA_DIR` and telemetry off. The clone had no `node_modules`, so references into external packages stay unresolved. "Before" is the build at the moment the problem was found; "after" includes the fixes below.

## Toolchain

| Tool          | Version or state                                                                                                       |
| ------------- | ---------------------------------------------------------------------------------------------------------------------- |
| Node          | 26.13.0                                                                                                                |
| pnpm          | 10.31.0                                                                                                                |
| Precise index | 3 of 3 TypeScript shards, Go 60 of 60 (1 left out), Rust 3 of 3; C#, Java and Python inferred (indexers not installed) |
| Target repo   | `dotnet/aspire` @ `b693ef67a` (full git history)                                                                       |

## Final index

A fresh index into an empty data folder with the finished build:

| Measure                            | Value                         |
| ---------------------------------- | ----------------------------- |
| Time                               | 303.4 s                       |
| Peak memory of the largest process | 2.8 GB                        |
| Symbols                            | 83,634 (66,093 function-like) |
| Edges                              | 211,130                       |
| Precise documents and edges        | 830 and 17,112                |
| Parse errors                       | 269                           |
| Out of memory                      | No                            |

## Summary: before vs. after

| Feature                                | Before                                                                         | After                                                          |
| -------------------------------------- | ------------------------------------------------------------------------------ | -------------------------------------------------------------- |
| **Go indexer**                         | Failed on a project template (`module {{projectNameLower}}/api`)               | **60 of 60 shards**, the template left out by name             |
| **Suggested test command**             | `pnpm vitest run ...`, although the extension uses Mocha through `vscode-test` | `(cd 'extension' && npm test)`                                 |
| **Explorer map**                       | 13.2 s                                                                         | **4.6 s**                                                      |
| **Explorer `review` view**             | Still laying out after 28 s                                                    | **10.4 s**                                                     |
| **"Skipped 4 files larger than 1 MB"** | Printed four times by `init`                                                   | Printed once                                                   |
| **Endpoints**                          | 0 (no built-in Express rules)                                                  | **29** from a 3-rule recipe                                    |
| **Edit hook, later edits**             | Not measured separately                                                        | 0.62 s (first edit of a session 0.65 s) against a 1.5 s budget |

## Scores

| Area                  | Score (1-5) | Why                                                                                                          |
| --------------------- | ----------- | ------------------------------------------------------------------------------------------------------------ |
| Precision and recall  | 3           | TypeScript, Go and Rust are precise. C#, most of the repository, keeps inferred edges without `scip-dotnet`. |
| Vertical completeness | 2           | The extension's server is mapped only in part and there are no tables in its TypeScript code.                |
| Speed and reliability | 3           | About 5 to 6 minutes for a full index of 8,000 files; hooks take 0.6 s.                                      |
| Actionability         | 4           | Exact origin leads and a command that runs. Test selection is broad: 113 files for one fix.                  |

## Fixes Verified on Aspire

- `scip/plan-go.ts`: a `go.mod` template is left out instead of failing the run.
- `tests/select.ts`: the command comes from the package's own `test` script when it has neither Vitest nor Jest (`bun test`, `npx mocha`, `node --test` or `npm test`).
- `packages/explorer/web/src/canvas/route.ts`, `mapLayout.ts`: links are routed with a directed search and a fixed amount of work. Laying out this map took over 5 minutes outside the browser before and takes 4 s now, with every box in the same place.
- `discover/index.ts`: the note about large files is printed once.

## Recipe and Traces

The stack is not mapped out of the box. A custom recipe of 3 Express rules maps 29 endpoints: 3 in the extension's own server, the sample apps and a project template. The 13 `/telemetry/*` routes are missed, because they are registered in a class method that receives the app as an argument.

## Key Verbatim Outputs

```text
Review 38c8b886d^...38c8b886d: 5 file(s), 17 symbol change(s) (5 added, 12 modified)
Risk: medium (30/100)
  +20 26 direct callers
  +10 changed function with complexity above 15 (28)
```

```text
Bug origin for range 766c12f..38c8b88
Fixed 7 functions in 2 files; blame covers 43 of 43 changed lines.
Likely causes (leads to check, not verdicts)
  1. #18602 Add VS Code resource debugging for .NET and Go
     last wrote 100% of the fixed lines; edited the fixed function createGoRunProcessIdentity
     merged 2026-10-29, 47 days before the fix
```

```text
203 groups · 477 functions · 7944 duplicate lines · 60 across workspaces
```

## Additional End-to-End Checks

- **Tests:** 113 of 2,177 selected for `38c8b886d`.
- **Origin:** `38c8b886d` leads to #18602 (100%); `a0b3c4104` to #19755 (100%). `origin_explain` rejects an invented cause with `unknown_key` and accepts the full explanation.
- **Rules:** two forbid rules: no `any` and no `console` (1 hit in 200 commits). `rules_lint` asks for consent before it runs anything.
- **Turn-end check:** the Stop hook blocks once for a planted forbidden call, an undeclared import, an exact copy (with the import line to use) and a new import cycle, then stays silent once everything is reported. `codeplumb check` exits 1 for the first three. A waiver or a baseline added in the same branch does not count.
- **Rule review:** a judgment rule makes the Stop hook ask for a review. A finding with an invented rule id is rejected, a real one is accepted, and the next Stop repeats it until it is fixed or disputed.
- **Config:** a threshold can be set and read back; a value out of range is rejected.
- **Describe and overview:** 3 of 3 descriptions accepted and found by their text; an overview saved and read back.
- **Edit and undo:** the working rows return to 0 and the duplicate totals do not change.
- **Explorer:** every view that applies answers 200 in headless Chromium with no console or page errors; `api-tables` and `table-usage` answer 404 when opened by URL, because the index has no tables. A second `codeplumb map` for the same repo prints the running URL; for another repo on the same port it exits 1 with `EADDRINUSE`.

## Known Gaps

- `scip-dotnet`, `scip-java` and `scip-python` are not installed on this machine, so those languages keep inferred edges.
- A router passed to a class method (`telemetry.register(app)`) is not followed, so 13 routes are missing.
- After switching to a commit far away the first MCP call refreshes the index and takes almost 5 minutes.
- On this map of 475 workspaces the longest declared-dependency lines, hidden by default, run straight instead of around the boxes.
- The frozen 3D map takes about 19 s to appear.
- 16 instruction references are flagged as stale; many are names of files that a skill tells the reader to create.
- Search joins words with AND, so one wrong word hides a match.
- `health` counts code in `test/` and `e2e/` folders that `duplicates` hides, so their group totals can differ.
