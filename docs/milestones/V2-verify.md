# V2 verification

Measurements that back claims in `docs/milestones/V2-plan.md`. Public pinned repos only (`evals/oss/repos.json`); aggregate numbers only.

## Cold index at 10,000+ files

The M8 bar: a 10,000-file repo is ready in about a minute. Measured in #22 with `evals/bench/cold-index.ts`.

**Verdict: missed.** CodePlumb's own share is 5 to 6 times the bar on both repos, and it is CPU-bound, not just slow because the machine was busy. The total including the SCIP indexers is 6 to 7 times the bar.

### Method

- Command: `codeplumb init` (it never calls a model, so it is the deterministic index; `--no-describe` does not exist) in the repo root, from a fresh `CLAUDE_PLUGIN_DATA` per run, under `/usr/bin/time -l`. 3 runs per repo, median reported.
- Precise mode on (the default). SCIP indexers on PATH: scip-typescript 0.6.2, scip-go 0.2.10, scip-python.
- Total is wall time of the whole process. Indexer share is the sum of the `precise: <lang> <status> (<ms> ms)` lines (the indexers run one after another). CodePlumb's own share is total minus indexer share.
- Peak RSS is the `maximum resident set size` as reported by `/usr/bin/time -l`. It is the largest single process, not a sum over the process tree.
- Repos: `n8n` at `bac26db` (25,056 files indexed, TypeScript plus Python) and `grafana` at `42c9c62` (17,158 files indexed, TypeScript, Go, Python), copied to a scratch directory first.

### Machine

Apple M3 Pro, 11 cores, 18 GiB RAM, macOS (Darwin 27), Node v26.13.0.

**The machine was not quiet.** Other jobs ran on it throughout. The 1-minute load average was 7 to 38 across the runs (per-run values below), against 11 cores. Wall times are therefore inflated by an unknown amount. Two things limit the damage: the process is single-threaded, so it competes for one core, and the user+sys CPU time of a no-precise run (n8n 218 s, grafana 302 s) is close to its wall time (247 s, 324 s). The indexing itself needs minutes of CPU, so the miss is not a load artifact. A rerun on an idle machine would still be better evidence for the exact figures.

### Results, precise mode (median of 3)

| Repo | Files  | Total | SCIP indexers | CodePlumb own | Peak RSS | Own share vs 60 s | Total vs 60 s |
| ---- | ------ | ----- | ------------- | ------------- | -------- | ----------------- | ------------- |
| n8n  | 25,056 | 349 s | 66.5 s        | 302 s         | 2.6 GiB  | miss              | miss          |

n8n caveat: the TypeScript indexer ran out of memory in all 3 runs, so n8n's TypeScript edges are inferred and the indexer time excludes a successful TypeScript run.
| grafana | 17,158 | 424 s | 65.5 s | 351 s | 3.2 GiB | miss | miss |

Runs (total / indexers / own, seconds; load average at the start of the run):

| Repo    | Run 1                       | Run 2                      | Run 3                      |
| ------- | --------------------------- | -------------------------- | -------------------------- |
| n8n     | 438 / 116 / 322 (load 7.2)  | 349 / 47 / 302 (load 13.0) | 323 / 67 / 257 (load 17.4) |
| grafana | 828 / 496 / 332 (load 11.5) | 412 / 61 / 351 (load 21.4) | 424 / 65 / 358 (load 37.6) |

Grafana run 1 is a loaded outlier in its indexer time (Go 293 s, TypeScript 201 s against 19 s and 41 s in the other runs); the median ignores it.

### Indexer status

- grafana: `go ok`, `python ok`, `ts ok` in all 3 runs (Go 19 to 20 s, TypeScript 41 to 43 s, Python about 2 s once warm).
- n8n: `python ok`, **`ts failed` in all 3 runs**. scip-typescript aborts with `FATAL ERROR: Ineffective mark-compacts near heap limit ... JavaScript heap out of memory` (about 4 GB, the Node default heap) after 39 to 92 s and exits with SIGABRT. CodePlumb prints `scip-typescript failed (signal SIGABRT); ts keeps inferred edges`, so the 25,000-file TypeScript half of n8n is indexed with inferred edges only. The n8n total therefore does not include a successful TypeScript indexer run; one would add time. n8n has a root `tsconfig.json` and no `node_modules` in the clone (a plain checkout, nothing installed).

### Comparison: `--no-precise` (one run, no bar)

| Repo    | Total (= CodePlumb own)       | CPU (user+sys) | Peak RSS                  | Load at start |
| ------- | ----------------------------- | -------------- | ------------------------- | ------------- |
| n8n     | 247 s (an earlier run: 309 s) | 218 s          | 2.2 GiB (1.3 GiB earlier) | 17 (26)       |
| grafana | 324 s (an earlier run: 412 s) | 302 s          | 3.5 GiB (2.4 GiB earlier) | 30 (28)       |

CodePlumb's own work is about the same with and without the indexers, so the cost is in CodePlumb's own phases after the index (and in reading and mapping the files), not in precise mode. This benchmark does not break CodePlumb's own share into phases; the follow-up is #48 (per-phase breakdown of `init`).

### Reading the result

- Earlier extrapolation (6,033 files in 28 s) predicted about 120 s for 25,000 files; the measurement of CodePlumb's own share (302 s for n8n) is 2.5 times that. The comparison is own share, not the no-precise total (247 s). Time does not scale linearly with file count.
- Nothing was optimized in this PR (non-goal).
