# Penpot Case Study Verification (Precise Mode)

Run on 2027-01-01 on an arm64 macOS machine (11 cores, 18 GB) against the locally built plugin (`pnpm build` → `plugin/dist/cli.js`), branch `claude/typescript-case-studies-21fcfa` on top of `98d5c6ee`, using the public repository [`penpot/penpot`](https://github.com/penpot/penpot) at commit `1c868a6bf3` (26,254 commits, 2,802 indexed files).

**Stack:** Clojure backend and ClojureScript frontend, a Rust renderer, and TypeScript plugins, media processor and MCP server. This study works on the plugin runtime and the two TypeScript servers.

Everything ran live in **precise mode** with an isolated `CODEPLUMB_DATA_DIR` and telemetry off. The clone had no `node_modules`, so references into external packages stay unresolved. "Before" is the build at the moment the problem was found; "after" includes the fixes below.

## Toolchain

| Tool          | Version or state                                                                                  |
| ------------- | ------------------------------------------------------------------------------------------------- |
| Node          | 26.13.0                                                                                           |
| pnpm          | 10.31.0                                                                                           |
| Precise index | 3 of 3 TypeScript shards, Clojure, Rust 2 of 2; Java and Python inferred (indexers not installed) |
| Target repo   | `penpot/penpot` @ `1c868a6bf3` (full git history)                                                 |

## Final index

A fresh index into an empty data folder with the finished build:

| Measure                            | Value                         |
| ---------------------------------- | ----------------------------- |
| Time                               | 134.1 s                       |
| Peak memory of the largest process | 3.1 GB                        |
| Symbols                            | 43,092 (35,921 function-like) |
| Edges                              | 224,738                       |
| Precise documents and edges        | 728 and 19,533                |
| Parse errors                       | 1                             |
| Out of memory                      | No                            |

## Summary: before vs. after

| Feature                    | Before                             | After                                                         |
| -------------------------- | ---------------------------------- | ------------------------------------------------------------- |
| **Clojure analysis**       | Failed: more than 256 MB of output | **Complete**, in parts                                        |
| **TypeScript workspaces**  | 4                                  | **34**                                                        |
| **Endpoints**              | 0 (no built-in Express rules)      | **7 of 7** in the two servers, from a 3-rule recipe           |
| **Edit hook, later edits** | Not measured separately            | 0.29 s (first edit of a session 0.3 s) against a 1.5 s budget |

## Scores

| Area                  | Score (1-5) | Why                                                                                       |
| --------------------- | ----------- | ----------------------------------------------------------------------------------------- |
| Precision and recall  | 4           | TypeScript, Clojure and Rust are precise.                                                 |
| Vertical completeness | 3           | Every TypeScript endpoint is mapped with its full path; no tables in the TypeScript code. |
| Speed and reliability | 4           | About 2 to 3 minutes for a full index of 2,800 files in six languages; hooks take 0.3 s.  |
| Actionability         | 4           | 8 of 922 tests for a plugin fix, run in the right package, and a sound origin lead.       |

## Fixes Verified on Penpot

- `scip/kondo.ts`: the analysis is split into halves when its output is too large.
- `workspace/index.ts`: a `pnpm-workspace.yaml` that holds only settings, and a stray `project.json` in a repository without `nx.json`, no longer hide the other packages. An inline `packages: [...]` list is read too.
- `recipe/engine.ts`: a router held in a class field (`this.app = express()`) is followed, when the class sets it once.

## Recipe and Traces

The stack is not mapped out of the box. A custom recipe of 3 Express rules maps all 7 endpoints of the media processor and the MCP server, with the paths their routers are mounted at (`POST /api/font/convert`). The SQL tables belong to the Clojure backend and are not reached from TypeScript.

## Key Verbatim Outputs

```text
Review c48c1b383a^...c48c1b383a: 4 file(s), 4 symbol change(s) (2 added, 2 modified)
Risk: low (4/100)
  +4 2 direct callers
```

```text
Bug origin for range dc9de54..c48c1b3
Fixed 2 functions in 2 files; blame covers 3 of 3 changed lines.
Likely causes (leads to check, not verdicts)
  1. commit ec1af4a :tada: Import penpot-plugins repository
     last wrote 67% of the fixed lines; edited the fixed function createPlugin
     merged 2025-12-30, 357 days before the fix
```

```text
183 groups · 410 functions · 3487 duplicate lines · 12 across workspaces
```

## Additional End-to-End Checks

- **Tests:** 8 of 922 selected for `c48c1b383a`.
- **Origin:** `c48c1b383a` leads to ec1af4a (67%), the import of the plugins repository, and #12090 (33%). `origin_explain` rejects an invented cause with `unknown_key` and accepts the full explanation.
- **Rules:** two forbid rules (no `any`, no `console`), 0 hits in 200 commits. `rules_lint` asks for consent before it runs anything.
- **Turn-end check:** the Stop hook blocks once for a planted forbidden call, an undeclared import, an exact copy (with the import line to use) and a new import cycle, then stays silent once everything is reported. `codeplumb check` exits 1 for the first three. A waiver or a baseline added in the same branch does not count.
- **Rule review:** a judgment rule makes the Stop hook ask for a review. A finding with an invented rule id is rejected, a real one is accepted, and the next Stop repeats it until it is fixed or disputed.
- **Config:** a threshold can be set and read back; a value out of range is rejected.
- **Describe and overview:** 3 of 3 descriptions accepted and found by their text; an overview saved and read back.
- **Edit and undo:** the working rows return to 0 and the duplicate totals do not change.
- **Explorer:** every view that applies answers 200 in headless Chromium with no console or page errors; `api-tables` and `table-usage` answer 404 when opened by URL, because the recipe declares no tables. A second `codeplumb map` for the same repo prints the running URL; for another repo on the same port it exits 1 with `EADDRINUSE`.

## Known Gaps

- `scip-java` and `scip-python` are not installed on this machine, so those few files keep inferred edges.
- The 2 flagged instruction references (`main.css`) are examples in skill files.
- Search joins words with AND, so one wrong word hides a match.
- `health` counts code in `test/` and `e2e/` folders that `duplicates` hides, so their group totals can differ.
