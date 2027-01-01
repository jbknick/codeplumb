# Cap Case Study Verification (Precise Mode)

Run on 2027-01-01 on an arm64 macOS machine (11 cores, 18 GB) against the locally built plugin (`pnpm build` → `plugin/dist/cli.js`), branch `claude/typescript-case-studies-21fcfa` on top of `98d5c6ee`, using the public repository [`CapSoftware/Cap`](https://github.com/CapSoftware/Cap) at commit `ee963578c` (23,043 commits, 4,985 indexed files).

**Stack:** Next.js web app with Drizzle and Effect HTTP APIs, and a Tauri desktop app in Rust.

Everything ran live in **precise mode** with an isolated `CODEPLUMB_DATA_DIR` and telemetry off. The clone had no `node_modules`, so references into external packages stay unresolved. "Before" is the build at the moment the problem was found; "after" includes the fixes below.

## Toolchain

| Tool          | Version or state                                     |
| ------------- | ---------------------------------------------------- |
| Node          | 26.13.0                                              |
| pnpm          | 10.31.0                                              |
| Precise index | 2 of 2 TypeScript shards, Rust 11 of 11 (1 left out) |
| Target repo   | `CapSoftware/Cap` @ `ee963578c` (full git history)   |

## Final index

A fresh index into an empty data folder with the finished build:

| Measure                            | Value                         |
| ---------------------------------- | ----------------------------- |
| Time                               | 751.7 s                       |
| Peak memory of the largest process | 5.8 GB                        |
| Symbols                            | 70,759 (57,389 function-like) |
| Edges                              | 328,437                       |
| Precise documents and edges        | 4,816 and 218,902             |
| Parse errors                       | 259                           |
| Out of memory                      | No                            |

## Summary: before vs. after

| Feature                        | Before                                                                    | After                                                                                                          |
| ------------------------------ | ------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| **Rust shards**                | 7 of 12 complete, 5 rejected by Cargo                                     | **11 of 11 complete, 1 left out** because its manifest inherits from a workspace that is not in the repository |
| **Stop hook**                  | 0.67 to 0.77 s; now and then out of time, with files named as not checked | **0.36 s**, complete                                                                                           |
| **Files left in the clone**    | An untracked `Cargo.lock`                                                 | None                                                                                                           |
| **Explorer `api-tables` view** | 26.2 s                                                                    | **0.7 s**                                                                                                      |
| **New file in the edit hook**  | Cut off at about 1.7 s, no findings                                       | **0.31 s**, findings shown                                                                                     |
| **Duplicates after an edit**   | 159 groups fell to 158 until the edit was undone                          | 159 throughout                                                                                                 |
| **Edit hook, later edits**     | Not measured separately                                                   | 0.28 s (first edit of a session 0.31 s) against a 1.5 s budget                                                 |

## Scores

| Area                  | Score (1-5) | Why                                                                                                  |
| --------------------- | ----------- | ---------------------------------------------------------------------------------------------------- |
| Precision and recall  | 4           | Every TypeScript and Rust shard that can be indexed is precise. 259 parse errors, all in Rust files. |
| Vertical completeness | 3           | Routes and tables are mapped, but 157 of 260 endpoints do not reach a table.                         |
| Speed and reliability | 3           | Hooks are quick, but a full index took 12.5 minutes, 7 of them in `rust-analyzer`.                   |
| Actionability         | 4           | Review, tests and origin all point at the right code.                                                |

## Fixes Verified on Cap

- `trace.ts`, `store/snapshot.ts`: the trace index is built once per snapshot instead of once per endpoint (260 times before).
- `indexer.ts`: new files fit the edit-hook budget, and an edit keeps the duplicate links of untouched functions.
- `scip/run.ts`, `scip/plan-rust.ts`: a vendored crate that Cargo places in the wrong workspace is indexed through a link outside it, a manifest that cannot be read is left out by name, and `Cargo.lock` files the run created are removed.
- `workspace/dirs.ts`, `dup/engine.ts`, `store/schema.ts`: folders are read once per run, duplicates are compared within one language, and importers are found through an index, so Stop finishes in time.

## Recipe and Traces

The stack is not mapped out of the box. A custom recipe of 15 rules maps 260 endpoints, all with a handler, among them 164 of 164 `route.ts` handlers, and 68 Drizzle tables; 103 endpoints reach a table.

## Key Verbatim Outputs

```text
Review 1a216c591^...1a216c591: 5 file(s), 4 symbol change(s) (4 modified)
Risk: medium (34/100)
  +4 2 direct callers
  +20 12 boundary crossings
  +10 changed function with complexity above 15 (201)
```

```text
Bug origin for range cc88b8d..1a216c5
  1. commit 1d89e7a fix(web): wait for the real WebM duration in the Trim and Speed tools
     last wrote 80% of the fixed lines; edited the fixed function SpeedController
     merged 2026-12-27, 5 days before the fix
```

```text
159 groups · 349 functions · 5220 duplicate lines · 22 across workspaces
```

## Additional End-to-End Checks

- **Tests:** 7 of 1,182 selected for `1a216c591`.
- **Origin:** `1a216c591` leads to 1d89e7a (80%); `56c007245` to #6710 (100%). `origin_explain` rejects an invented cause with `unknown_key` and accepts the full explanation.
- **Rules:** two forbid rules (no `any`, no `@ts-ignore`), 0 hits in 200 commits. `rules_lint` asks for consent before it runs anything.
- **Turn-end check:** the Stop hook blocks once for a planted forbidden call, an undeclared import, an exact copy (with the import line to use) and a new import cycle, then stays silent once everything is reported. `codeplumb check` exits 1 for the first three. A waiver or a baseline added in the same branch does not count.
- **Rule review:** a judgment rule makes the Stop hook ask for a review. A finding with an invented rule id is rejected, a real one is accepted, and the next Stop repeats it until it is fixed or disputed.
- **Config:** a threshold can be set and read back; a value out of range is rejected.
- **Describe and overview:** 3 of 3 descriptions accepted and found by their text; an overview saved and read back.
- **Edit and undo:** the working rows return to 0 and the duplicate totals do not change.
- **Explorer:** every view that applies answers 200 in headless Chromium with no console or page errors; `page-api` answers 404 when opened by URL, because no page rules exist. A second `codeplumb map` for the same repo prints the running URL; for another repo on the same port it exits 1 with `EADDRINUSE`.

## Known Gaps

- A full index is slow because `rust-analyzer` loads each of 11 Cargo workspaces separately.
- 259 parse errors, all in Rust files.
- 148 Next.js pages are not mapped.
- After files are added or removed, the first MCP call refreshes the whole repo and took 22 s.
- Search joins words with AND, so one wrong word hides a match.
- `health` counts code in `test/` and `e2e/` folders that `duplicates` hides, so their group totals can differ.
