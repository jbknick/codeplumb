# Sandcastle Case Study Verification (Precise Mode)

Run on 2026-12-31 on an arm64 macOS machine against the locally built plugin (`pnpm build` → `plugin/dist/cli.js`) on branch `codeplumb/audit-cleanup`, using public repository [`mattpocock/sandcastle`](https://github.com/mattpocock/sandcastle) at commit `07e7d962` (481 indexed files).

Everything below was run live in **precise mode** (`scip-typescript` 0.6.2) with an isolated `CODEPLUMB_DATA_DIR`. No private repository data is included.

## Toolchain

| Tool              | Version                                                 |
| ----------------- | ------------------------------------------------------- |
| Node              | 26.13.0                                                 |
| `scip-typescript` | 0.6.2 (`/usr/local/bin/scip-typescript`)                |
| Target repo       | `mattpocock/sandcastle` @ `07e7d962` (full git history) |

## Summary: v0.24.1 vs. Verified Local Build

| Feature                              | v0.24.1 (case study baseline)                                                                                                    | Verified local build (`codeplumb/audit-cleanup`)                                                                                                                                    |
| ------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Precise TS indexing**              | 28 s, 0.8 GB, 0 parse errors                                                                                                     | **6.4 s total** (`4.0 s` SCIP across **2/2 shards**), 481/481 SCIP docs, 6,398 SCIP edges, 0 parse errors                                                                           |
| **Boundary rule import & inference** | Proposed `cloudflare-bridge` as `(none)` with confidence `1.00`                                                                  | Auto-imported `.dependency-cruiser.mjs` (`src -> not:tests`, `tests`); `cloudflare-bridge` dropped to confidence **`0.00`**; `scripts -> src` kept at `1.00`                        |
| **Rules audit discovery**            | Only read `AGENTS.md`, missing `.sandcastle/CODING_STANDARDS.md` and `.agents/skills/*/SKILL.md`                                 | Automatically discovers **6 files** (`.sandcastle/CODING_STANDARDS.md`, `.agents/skills/{pre-release,verify}/SKILL.md`, `AGENTS.md`, template `CODING_STANDARDS.md`), **225 rules** |
| **Blast radius (`review #1933`)**    | Mixed test files into direct-caller risk count (`51 direct callers`)                                                             | Excludes test files from production risk count (**`36 direct callers`** in risk; hop-1 list still shows all 51 including tests for test-impact visibility)                          |
| **Duplicates**                       | 3 groups, 59 duplicate lines (`tarDirectory`, `toHostPath`, `isAheadOfHead`); 1-line `shellEscape` below `EXACT_MIN_STMTS` floor | **3 groups, 7 functions, 59 duplicate lines** (`tarDirectory`, `toHostPath`, `isAheadOfHead`); known min-statement floor for 1-line helpers                                         |
| **Symbol graph (`node`)**            | `runOnSandboxReadyHooks` links to both `run()` and `createSandbox()` paths                                                       | Exact 2 callers (`SandboxLifecycle.ts#setUpSandbox`, `createSandbox.ts#runReadyHooks`), fan-in 3, fan-out 6                                                                         |
| **Bug origin (`origin`)**            | `#1630`: `#1 9d6dfba`; `#1933`: missed `b2123e42` (omission bug in separate copy)                                                | `#1630`: **`#1 commit 9d6dfba`** (100% of fixed lines, 213 days before fix); `#1933`: `#1490` (blame-based origin cannot attribute untouched omission copies)                       |
| **Gate check (`check`)**             | Reported init-generated `.codeplumb/rules.json`                                                                                  | `CodePlumb check: no findings in 1 file(s); policy from 07e7d9626187.`                                                                                                              |

---

## Fixes Verified on Sandcastle

- `packages/core/src/rules/audit.ts` (`isInstructionPath`): Added discovery for `CODING_STANDARDS.md`, `CONVENTIONS.md`, and `.{agents,claude}/skills/**/SKILL.md` so rules audit finds where real repositories keep coding rules.
- `packages/core/src/review/impact.ts`: Excluded test files (`!isTestFile(g.pathOf(id))`) from the risk score's `hop1Callers` count so adding tests never increases blast-radius risk.
- `packages/core/src/rules/infer.ts` (from Postiz): Disconnected group `cloudflare-bridge` now receives confidence `0.00` instead of `1.00`.

## Key Verbatim Outputs

```text
Indexed 481 files in 6380 ms
  symbols:       2498
  function-like: 1786
  edges:         11935
  unresolved:    203
  parse errors:  0
  scip:          481 documents, 6398 edges, 33037 unmapped, 2930 other references, 0 stale, 409 member references, 21151 external, 11886 unmodeled, 2 inferred edges kept (not resolved by the index)
  precise:       ts ok (3999 ms, 2 of 2 shards), 2 inferred edges kept where the index did not resolve the reference
```

```text
Review 78dd0279~1...78dd0279: 4 file(s), 12 symbol change(s) (3 added, 8 modified, 1 removed)
Risk: high (60/100)
  +30 signature changed on an exported symbol
  +20 36 direct callers
  +10 changed function in a file no test imports
```

```text
Instruction files discovered (6):
  .agents/skills/pre-release/SKILL.md
  .agents/skills/verify/SKILL.md
  .sandcastle/CODING_STANDARDS.md
  AGENTS.md
  src/templates/parallel-planner-with-review/CODING_STANDARDS.md
  src/templates/sequential-reviewer/CODING_STANDARDS.md
```

## Additional End-to-End Checks

- **Harness-native `describe` & `overview` (`#745`)**: Claimed 3 functions (`pending`: `1221 -> 1218`), `3/3` accepted (`0` rejected, `0` fallbacks, zero external `claude -p`), workspace overview saved and read back cleanly.
- **Forbid syntax patterns (`rules backtest`)**: Encoded `.sandcastle/CODING_STANDARDS.md`'s `sandbox-posix-join` (`path.join($$$A)` under `src/sandboxes/**`) and `no-dynamic-node-import` (`import("node:...")` under `src/**`) as version-2 `forbid` rules and ran `codeplumb rules backtest --commits 200` on both (completed in 16 s with zero errors).
- **Live Explorer (`codeplumb map`)**: Started live server on `127.0.0.1:43124` and verified in headless Chromium across `#/project-map` and `#/duplicates` (`3 groups · 7 functions · about 59 duplicated lines`: `tarDirectory`, `toHostPath`, `isAheadOfHead`) with **zero console errors, zero page errors, and zero 4xx/5xx API responses**.
