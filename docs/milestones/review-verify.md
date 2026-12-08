# Review plan verification: hooks and PR comment (#25)

Closes the two "Still unverified" items of `docs/milestones/Review-plan.md`. Part of mission #14.

Readability sign-off: pending maintainer.

## Setup

- Machine: Apple M3 Pro, 11 cores, macOS 27.2.1, Node v26.13.0, pnpm 10.31.0. Code: `main` at `aa25f13f` (v0.10.0 plus the marketplace pin).
- #18 (precise mode by default) has merged as PR #36. The hook numbers below were measured before it. The code covers the SCIP-spawn concern for hooks: PostToolUse indexes single files in the working layer, which never starts an indexer, and `heal` (SessionStart and the git hooks) passes `runIndexers: false`; tripwire tests in `packages/core/src/scip/run.test.ts` and `packages/core/src/heal/heal.test.ts` cover both. The hook timing verdicts stay "not shown" until the quiet-machine re-run in #40.
- Corpus: `formbricks/formbricks` at `b52ebf833e92c1205d95492dc43567760ef56706` (`pnpm eval:clone`), a `git clone --local` copy of the shared clone, indexed cold with `indexRepo`, then 23 groups written to its overlay (one per directory under `apps/*` and `packages/*` with a `package.json`, `mayUse` from the package dependencies).
- Edits: one import appended per file, from a group the file's group does not list, plus an export that uses it (16 planned files, the first 1 or 5 used). Each run uses a fresh copy of the data directory and a reset repo. Wall time of the whole `node cli.js hook ...` process; CPU time (user plus sys) from `/usr/bin/time -p`.
- The machine was not quiet. Other agents and Spotlight were running throughout: the 1-minute load average was 8 to 146 on an 11-core machine. Load at the start of each measurement is beside it below. No quiet window appeared in about two hours of waiting, so the wall times are inflated and the verdicts are marked accordingly.

## Hooks

### (a) Stop hook with a team cache (`evals/bench/stop-hook-team.ts --json`, 20 runs per invocation, 5 edited files, 200 open change sets)

| Invocation     | Load at start (1, 5, 15 min) | Median (ms) | p95 (ms) | Under 1,500 ms |
| -------------- | ---------------------------- | ----------- | -------- | -------------- |
| 1 (quietest)   | 23.21, 30.30, 26.76          | 569         | 751      | yes            |
| 2              | 25.68, 30.29, 26.86          | 866         | 1,815    | no             |
| 3              | 27.16, 30.03, 26.92          | 1,334       | 1,567    | no             |
| earlier set, 1 | 18.83, 10.76, 6.57           | 277         | 355      | yes            |
| earlier set, 2 | 18.35, 11.07, 6.76           | 451         | 590      | yes            |
| earlier set, 3 | 21.52, 12.23, 7.27           | 324         | 459      | yes            |

Verdict: not conclusive. The quietest set (load 18 to 22, earlier set) passes with p95 355 to 590 ms; at load 25 and above the same bench goes over the bar (p95 1,815 and 1,567 ms). The `--baseline` run (no team cache) was not made, so the cost of the team line is not separated from the load.

### (b) PostToolUse and Stop on formbricks with 23 groups

20 runs each. The PostToolUse row is per call (one call for the one-file turn, five calls for the five-file turn, so 100 calls). Run first with the hook's own 1,500 ms budget (`POST_TOOL_BUDGET_MS`) and then with it lifted (`CODEPLUMB_POST_TOOL_BUDGET_MS=60000`) to see what the work costs.

| Run                                   | Load at start (1 min) | Hook        | Wall median / p95 (ms) | CPU median / p95 (ms) |
| ------------------------------------- | --------------------- | ----------- | ---------------------- | --------------------- |
| default budget, 1 file                | 6.9                   | PostToolUse | 3,075 / 5,553          | not measured          |
| default budget, 1 file                | 6.9                   | Stop        | 3,323 / 6,551          | not measured          |
| default budget, 5 files               | 86                    | PostToolUse | 2,850 / 3,756          | not measured          |
| default budget, 5 files               | 86                    | Stop        | 2,918 / 3,612          | not measured          |
| budget lifted, 1 file                 | 112                   | PostToolUse | 7,975 / 32,516         | 6,240 / 6,650         |
| budget lifted, 1 file                 | 112                   | Stop        | 737 / 2,308            | 510 / 570             |
| budget lifted, 5 files                | 146                   | PostToolUse | 4,732 / 36,606         | 5,400 / 6,460         |
| budget lifted, 5 files                | 146                   | Stop        | 530 / 2,521            | 550 / 610             |
| budget lifted, 1 file (probe, 2 runs) | 38                    | PostToolUse | 5,154 / 6,212          | 5,800 / 6,180         |
| budget lifted, 1 file (probe, 2 runs) | 38                    | Stop        | 381 / 465              | 480 / 510             |

What the numbers say:

- With the default budget, no run produced a crossing line for the Stop hook (the output was empty in all 40 turns): the PostToolUse work did not finish inside its 1,500 ms deadline on this machine, so it failed open. With the budget lifted, the same turns printed the expected crossing lines (274 characters for one file, 460 for five).
- PostToolUse needs about 5.4 to 6.2 s of CPU per call with the budget lifted, at loads of 38, 112 and 146 alike. That CPU time does not follow the load, which points at the call itself and not at the machine. Wall time at the same loads is unusable (up to 42 s).
- Stop costs about 0.5 s of CPU; its wall time under load is 0.4 to 2.5 s.
- The M17 report (`M17.md`, "Hook time after the fix (#360)") measured PostToolUse at about 0.9 s wall per call on the same repository at load 3 to 5. This run does not reproduce that. Either the call has regressed since #360 or the CPU time is inflated by the load; this set cannot tell which.

Verdict: PostToolUse p95 under 1,500 ms: not shown (the work is cut by its own 1,500 ms deadline and measures about 5.5 s of CPU when it is not). Stop p95 under 1,500 ms: not shown (passes at load below about 22, fails at 25 and above). A quiet-machine re-run is needed; follow-up issue #40 opened for it.

## PR comment

`action/src/comment.test.ts` renders the comment for `fixtures/deep-radius.review.json` with two hubs and four duplicate groups and snapshots it to `action/src/__snapshots__/deep-radius-comment.md`.

| Case                                                                      | Characters | Lines | `<details>` blocks | Against 65,536                          |
| ------------------------------------------------------------------------- | ---------- | ----- | ------------------ | --------------------------------------- |
| deep-radius, 2 hubs, 4 duplicate groups (the sample below)                | 2,135      | 63    | 2                  | 3% of the limit                         |
| 30 changed symbols, 10 consumers each, 15 duplicate groups (caps reached) | 30,923     | 566   | 15                 | 47%                                     |
| 60 changed symbols, 200 consumers each, 40 duplicate groups               | 31,592     | 599   | 15                 | 48%                                     |
| the same with 120-character names                                         | 10,550     | 102   | 0                  | 16% (sections left out, footer says so) |

Caps (`CAPS` in `action/src/comment.ts`): 15 duplicate groups with 6 members each, 30 changed rows, 10 crossings, 10 team pairs, 10 notes, 3 hubs, 15 consumer blocks of 10 direct and 10 potential lines each. The body is cut to `MAX_BODY` (60,000) by dropping the least important sections, so it stays under GitHub's limit in every case tried.

Collapsing: only the Consumers section collapses (`<details>`, one block per changed symbol, up to 15, with the rest named in a sentence). The other sections (duplicates, changed symbols, crossings, team boundaries, notes) do not collapse past their caps; they list the cap and then one "and N more" line. The check "every section collapses past its cap" is therefore not met as written. The comment redesign is a non-goal here, so nothing was changed; the maintainer decides whether "and N more" is enough.

### Rendered sample (deep-radius, two hubs, four duplicate groups)

```markdown
<!-- codeplumb:pr-comment -->
## CodePlumb: what this pull request changes

**Risk: low (12/100)** · 1 file · 1 symbol change (1 modified) · `main...feature`

- `+2 1 direct callers`
- `+10 changed function in a file no test imports`

### Duplicates

4 groups with code this pull request adds or changes · 8 functions · 28 duplicate lines

1. **exact**, 2 functions, 14 lines: keep `packages/app/src/feature0.ts:3 doThing0`
   - `packages/lib/src/old0.ts:3 doThing0` (exact 1.00)
2. **exact**, 2 functions, 14 lines: keep `packages/app/src/feature1.ts:3 doThing1`
   - `packages/lib/src/old1.ts:3 doThing1` (exact 1.00)
3. **exact**, 2 functions, 14 lines: keep `packages/app/src/feature2.ts:3 doThing2`
   - `packages/lib/src/old2.ts:3 doThing2` (exact 1.00)
4. **exact**, 2 functions, 14 lines: keep `packages/app/src/feature3.ts:3 doThing3`
   - `packages/lib/src/old3.ts:3 doThing3` (exact 1.00)

### Changed symbols (1)

| Change   | Symbol | Where                         | Direct | Potential |
| -------- | ------ | ----------------------------- | -----: | --------: |
| modified | `base` | `packages/core/src/base.ts:1` |      1 |         3 |

### Consumers

Reachable (4+ hops): 615

Hubs: `hub` (610), `shared` (240)

<details>
<summary>`base`: 1 direct, 3 potential</summary>

Directly affected (1):

- `step1 (function, packages/core/src/step1.ts:3) calls`

Potentially affected (3):

- `hub (function, packages/core/src/hub.ts:3) calls via step1 (hop 3)`
- `step2 (function, packages/core/src/step2.ts:3) calls via step1 (hop 2)`
- `step3 (function, packages/core/src/step3.ts:3) calls via step1 (hop 3)`

</details>

<details>
<summary>`packages/core/src/base.ts`: 1 direct, 3 potential</summary>

Directly affected (1):

- `step1.ts (file, packages/core/src/step1.ts) imports`

Potentially affected (3):

- `hub.ts (file, packages/core/src/hub.ts) imports via packages/core/src/step1.ts (hop 3)`
- `step2.ts (file, packages/core/src/step2.ts) imports via packages/core/src/step1.ts (hop 2)`
- `step3.ts (file, packages/core/src/step3.ts) imports via packages/core/src/step1.ts (hop 3)`

</details>

<sub>CodePlumb · duplicate tiers: exact and near · no model calls · updated for feature</sub>
```

Readability sign-off: pending maintainer.
