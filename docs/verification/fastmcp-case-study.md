# FastMCP Case Study Verification (Precise Mode)

Run on 2027-01-01 on an arm64 macOS machine (11 cores, 18 GB) against the locally built plugin (`pnpm build` → `plugin/dist/cli.js`), branch `claude/typescript-case-studies-21fcfa` on top of `98d5c6ee`, using the public repository [`PrefectHQ/fastmcp`](https://github.com/PrefectHQ/fastmcp) at commit `66129630` (5,587 commits, 1,573 indexed files).

**Stack:** Python framework for MCP servers and clients, with a TypeScript package in `ts/`. This study works on the TypeScript package.

Everything ran live in **precise mode** with an isolated `CODEPLUMB_DATA_DIR` and telemetry off. The clone had no `node_modules`, so references into external packages stay unresolved. "Before" is the build at the moment the problem was found; "after" includes the fixes below.

## Toolchain

| Tool          | Version or state                                                        |
| ------------- | ----------------------------------------------------------------------- |
| Node          | 26.13.0                                                                 |
| pnpm          | 10.31.0                                                                 |
| Precise index | 3 of 3 TypeScript shards; Python inferred (`scip-python` not installed) |
| Target repo   | `PrefectHQ/fastmcp` @ `66129630` (full git history)                     |

## Final index

A fresh index into an empty data folder with the finished build:

| Measure                            | Value                         |
| ---------------------------------- | ----------------------------- |
| Time                               | 40.1 s                        |
| Peak memory of the largest process | 1.6 GB                        |
| Symbols                            | 21,117 (18,116 function-like) |
| Edges                              | 41,476                        |
| Precise documents and edges        | 288 and 4,842                 |
| Parse errors                       | 0                             |
| Out of memory                      | No                            |

## Summary: before vs. after

| Feature                                 | Before                                                                                            | After                                                          |
| --------------------------------------- | ------------------------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| **Stale instruction references**        | 29 flagged, 26 of them MCP method names such as `tools/list` and media types such as `text/plain` | **1 flagged**                                                  |
| **Totals printed by `codeplumb index`** | 1,569 files and 41,004 edges, while the index held 1,573 and 41,448                               | The same totals as `init`                                      |
| **Endpoints**                           | 0 (no recipe)                                                                                     | **28**, all with a handler, from a 4-rule recipe               |
| **Edit hook, later edits**              | Not measured separately                                                                           | 0.22 s (first edit of a session 0.20 s) against a 1.5 s budget |

## Scores

| Area                  | Score (1-5) | Why                                                                                                                     |
| --------------------- | ----------- | ----------------------------------------------------------------------------------------------------------------------- |
| Precision and recall  | 3           | The TypeScript package is precise. The Python code, most of the repository, keeps inferred edges without `scip-python`. |
| Vertical completeness | 3           | Every tool, resource and prompt with a written name is mapped to its handler. The package has no tables.                |
| Speed and reliability | 5           | Under a minute for a full index; hooks take a quarter of a second.                                                      |
| Actionability         | 4           | Exact origin leads, and a test command that runs in the right package.                                                  |

## Fixes Verified on FastMCP

- `rules/audit.ts`: a word with a slash and no extension is read as a path only when its first folder exists.
- `cli/src/commands/index.ts`: a full `index` prints the totals of the finished index, as `init` does.

## Recipe and Traces

A custom recipe of 4 rules treats an MCP server as a router and its tools, resources and prompts as entry points: 20 tools, 6 resources and 2 prompts, all 28 with a handler. They are listed as endpoints with a made-up method, such as `TOOL /add_note` and `RESOURCE /notes://all`; the leading slash is added by CodePlumb.

## Key Verbatim Outputs

```text
Review 6920e844^...6920e844: 2 file(s), 2 symbol change(s) (1 added, 1 modified)
Risk: low (12/100)
  +2 1 direct callers
  +10 changed function with complexity above 15 (29)
```

```text
Likely causes (leads to check, not verdicts)
  1. #8045 Send OpenAPI JSON query and header parameters as JSON in TypeScript
     last wrote 100% of the fixed lines; edited the fixed function buildRequest
     merged 2026-12-29, 2 days before the fix
```

```text
41 groups · 98 functions · 1215 duplicate lines · 0 across workspaces
```

## Additional End-to-End Checks

- **Tests:** 53 of 751 selected for `6920e844`, as `(cd 'ts' && npx vitest run ...)`.
- **Origin:** `6920e844` leads to #8045 (100%); `f57bb1cf` to #7574 (79%) and 7d34ece (19%). `origin_explain` rejects an invented cause with `unknown_key` and accepts the full explanation.
- **Rules:** two forbid rules (no `any`, no `console` in the server code), 0 hits in 200 commits. `rules_lint` asks for consent before it runs anything.
- **Turn-end check:** the Stop hook blocks once for a planted forbidden call, an undeclared import, an exact copy (with the import line to use) and a new import cycle, then stays silent once everything is reported. `codeplumb check` exits 1 for the first three. A waiver or a baseline added in the same branch does not count.
- **Rule review:** a judgment rule makes the Stop hook ask for a review. A finding with an invented rule id is rejected, a real one is accepted, and the next Stop repeats it until it is fixed or disputed.
- **Config:** a threshold can be set and read back; a value out of range is rejected.
- **Describe and overview:** 3 of 3 descriptions accepted and found by their text; an overview saved and read back.
- **Edit and undo:** the working rows return to 0 and the duplicate totals do not change.
- **Explorer:** every view that applies answers 200 in headless Chromium with no console or page errors; `api-tables` and `table-usage` answer 404 when opened by URL, because the index has no tables, and `feature-path` is empty. A second `codeplumb map` for the same repo prints the running URL; for another repo on the same port it exits 1 with `EADDRINUSE`.

## Known Gaps

- `scip-python` is not installed on this machine, so Python keeps inferred edges.
- 2 resources whose URI is built at run time are left out, and the example tools registered through `notesApp.server` are not followed.
- Search joins words with AND, so one wrong word hides a match.
- `health` counts code in `test/` and `e2e/` folders that `duplicates` hides, so their group totals can differ.
