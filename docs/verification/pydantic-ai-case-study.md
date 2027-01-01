# Pydantic AI Case Study Verification (Precise Mode)

Run on 2027-01-01 on an arm64 macOS machine (11 cores, 18 GB) against the locally built plugin (`pnpm build` → `plugin/dist/cli.js`), branch `claude/typescript-case-studies-21fcfa` on top of `98d5c6ee`, using the public repository [`pydantic/pydantic-ai`](https://github.com/pydantic/pydantic-ai) at commit `a2e21a838` (8,475 commits, 3,652 indexed files).

**Stack:** Python agent framework (77 MB of Python), with a TypeScript web UI in `src/pydantic_ai_pax/web-ui`. This study works on the web UI.

Everything ran live in **precise mode** with an isolated `CODEPLUMB_DATA_DIR` and telemetry off. The clone had no `node_modules`, so references into external packages stay unresolved. "Before" is the build at the moment the problem was found; "after" includes the fixes below.

## Toolchain

| Tool          | Version or state                                                       |
| ------------- | ---------------------------------------------------------------------- |
| Node          | 26.13.0                                                                |
| pnpm          | 10.31.0                                                                |
| Precise index | 1 of 1 TypeScript shard; Python inferred (`scip-python` not installed) |
| Target repo   | `pydantic/pydantic-ai` @ `a2e21a838` (full git history)                |

## Final index

A fresh index into an empty data folder with the finished build:

| Measure                            | Value                         |
| ---------------------------------- | ----------------------------- |
| Time                               | 202.5 s                       |
| Peak memory of the largest process | 2.6 GB                        |
| Symbols                            | 98,388 (86,130 function-like) |
| Edges                              | 210,755                       |
| Precise documents and edges        | 64 and 1,093                  |
| Parse errors                       | 0                             |
| Out of memory                      | No                            |

## Summary: before vs. after

| Feature | Before | After |
| ------- | ------ | ----- |

| **Access through a constant** | `localStorage.getItem(SEEN_KEY)` was dropped | **Mapped** to `pax-sidebar-seen` |
| **Edit hook, later edits** | Not measured separately | 0.26 s (first edit of a session 0.30 s) against a 1.5 s budget |

## Scores

| Area                  | Score (1-5) | Why                                                                                                               |
| --------------------- | ----------- | ----------------------------------------------------------------------------------------------------------------- |
| Precision and recall  | 3           | The web UI is precise. The Python code, nearly all of the repository, keeps inferred edges without `scip-python`. |
| Vertical completeness | 2           | The web UI's stored state and its requests are mapped, but the Python service that answers them is not.           |
| Speed and reliability | 3           | About 4 to 6 minutes for a full index, from the volume of Python. Hooks take 0.3 s.                               |
| Actionability         | 4           | Small test selection (11 of 1,506) and usable origin leads for a fix that touched 38 functions.                   |

## Fixes Verified on Pydantic AI

- `recipe/data-access.ts`: a read or write whose table is named by a string constant, of the file or imported, is mapped.

## Recipe and Traces

A custom recipe of 4 rules maps what the web UI does. The 13 browser storage keys it uses count as tables, with every one of their 31 reads and writes. 50 of its 52 calls to the Python service have a readable method and path. Recipe rules cannot read Python, so the service's own routes are missing and the calls have nothing to link to.

## Key Verbatim Outputs

```text
Review 8058f4789^...8058f4789: 38 file(s), 88 symbol change(s) (29 added, 55 modified, 4 removed)
Risk: medium (40/100)
  +20 40 direct callers
  +10 changed function with complexity above 15 (271)
  +10 changed function in a file no test imports
```

```text
Likely causes (leads to check, not verdicts)
  1. #11616 Redesign the `clai2` web sidebar to match Codex desktop: stable order, clear ...
     last wrote 15% of the fixed lines; edited the fixed function WebService.projects
     merged 2026-11-02, 43 days before the fix
```

```text
49 groups · 110 functions · 1455 duplicate lines · 3 across workspaces
```

## Additional End-to-End Checks

- **Tests:** 11 of 1,506 selected for `8058f4789`, as one `pytest` command.
- **Origin:** `8058f4789` leads to #11616 (15%) and #10446 (10%); `a9790553e` to #10289 (23%) and #8818 (17%). `origin_explain` rejects an invented cause with `unknown_key` and accepts the full explanation.
- **Rules:** two forbid rules (no `any`, no direct `localStorage`), 0 hits in 200 commits. `rules_lint` asks for consent before it runs anything.
- **Turn-end check:** the Stop hook blocks once for a planted forbidden call, an undeclared import, an exact copy (with the import line to use) and a new import cycle, then stays silent once everything is reported. `codeplumb check` exits 1 for the first three. A waiver or a baseline added in the same branch does not count.
- **Rule review:** a judgment rule makes the Stop hook ask for a review. A finding with an invented rule id is rejected, a real one is accepted, and the next Stop repeats it until it is fixed or disputed.
- **Config:** a threshold can be set and read back; a value out of range is rejected.
- **Describe and overview:** 3 of 3 descriptions accepted and found by their text; an overview saved and read back.
- **Edit and undo:** the working rows return to 0 and the duplicate totals do not change.
- **Explorer:** every view that applies answers 200 in headless Chromium with no console or page errors; `endpoints`, `api-tables` and `feature-path` answer 404 when opened by URL, because the index has no endpoints, and `table-usage` is empty. A second `codeplumb map` for the same repo prints the running URL; for another repo on the same port it exits 1 with `EADDRINUSE`.

## Known Gaps

- The FastAPI routes of the Python service are not mapped.
- `scip-python` is not installed on this machine, so Python keeps inferred edges.
- After switching to a commit far away (1,940 changed Python files) the first MCP call refreshes the index and takes about 4 minutes.
- 11 instruction references are flagged as stale: most are file names of another project and GitHub action names in `.github/workflows/AGENTS.md`.
- Search joins words with AND, so one wrong word hides a match.
- `health` counts code in `test/` and `e2e/` folders that `duplicates` hides, so their group totals can differ.
