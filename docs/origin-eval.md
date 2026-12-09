# Origin eval

`pnpm eval:origin` replays 30 real bug fixes from public repositories and prints where the true cause lands in the list that `codeplumb origin` gives for the fix. Run it again after any change to the order to see the difference.

## What a pair is

A pair is one fix and the pull request that caused the bug. `evals/origin/pairs.json` holds, per pair: the repository (`owner/name` and clone URL), the fix pull request number, the fix's base and head commit ids, the cause pull request number and commit id, and the rank the cause is expected to have. It holds no titles, descriptions or code. The 30 pairs come from 6 repositories (hono, hugo, formbricks, vite, astro, gitea). The base is the first parent of the fix head; the fixes are squash or merge commits.

The expected counts are stored in the file too: the cause at rank 1 for 19 pairs, in the top 2 for 25, in ranks 1 to 9 for 28, and in the list at all for 29 (for one pair the cause is not a candidate at all). A difference from them is reported pair by pair; the eval never changes the order, the pairs or the expected ranks to match.

## How the cause was decided

For most pairs the fix pull request says in its text which earlier pull request introduced the bug (for example "regression from #123"), and that pull request is the cause. For the others the cause was decided by reading the fix and the history around it, so it is a judgment, not a fact stated by the authors.

## Run it

```sh
pnpm build
pnpm eval:origin                       # all 30 pairs
pnpm eval:origin --pair "honojs/hono#5587"
pnpm eval:origin --save-reports ~/origin-reports
pnpm eval:origin --check               # exit 1 when a count is below the expected one
```

For each pair the script clones the repository in full (once per repository; a shallow or blobless clone gives wrong ranks and wrong timings), checks out the fix head, runs `codeplumb index` (timed, reported on its own) and then `codeplumb origin <base>...<head> --json --timings` (timed). The rank is the 1-based position of the cause in the likely list followed by the possible list.

- `--cache <dir>` (or `CODEPLUMB_ORIGIN_CACHE`): clones, scratch index data and the resume file; default `~/.cache/codeplumb-eval-origin`. It must be outside this repository. The full clones of the 6 repositories take about 2 GB; indexing a Go repository with `scip-go` can need many more GB of scratch space while it runs.
- `--save-reports <dir>`: writes each report, as canonical JSON, to `<dir>/<owner>__<name>-<fix pr>.json`.
- Resume: every finished pair is written to `<cache>/results.json`; running it again skips it (a finished pair whose saved report is missing is run again). `--fresh` ignores the file.
- Put `scip-typescript` and `scip-go` on `PATH` for precise mode; without them the graph is less exact and ranks may differ.
- The eval is not part of `pnpm check`. Its unit tests (the table, the pairs file, resume, saved reports) use no network, and `packages/core/src/origin/rank.fixture.test.ts` pins the order itself on the signals of all 30 pairs (blame, match, hop, merge time; no titles or code): 19, 25, 28 and 29.

## Results

Measured 2026-12-09 on an Apple M3 Pro (11 cores), node 26.13, `codeplumb` 0.12.0, with the load of other jobs on the machine. **21 of the 30 pairs have been run**: the 9 pairs of the two Go repositories that are left (2 of hugo, 7 of gitea) are not measured yet, because indexing a large Go repository with `scip-go` took more scratch disk space than the run was allowed to use. The totals below are for the 21 pairs that ran, not for 30; compare each with the expected count of the same 21 pairs.

```
pair                        rank  section   expected  index s  report s
honojs/hono#5587               1  likely           1      9.0       2.1
honojs/hono#5297               2  likely           2      8.1       1.0
honojs/hono#5239               1  likely           1      6.9       0.8
formbricks/formbricks#8932     2  likely           2     28.2       2.6
formbricks/formbricks#8865     5  possible         5     27.5       1.4
formbricks/formbricks#8616     1  likely           1     24.9       1.0
formbricks/formbricks#8253     1  likely           1     23.2       1.5
formbricks/formbricks#7755     2  likely           2     20.1       5.1
gohugoio/hugo#15605            -  -                -    192.3       3.6
vitejs/vite#3292               2  likely           2      2.4       1.1
withastro/astro#3661           1  likely           1      4.4       3.1
vitejs/vite#4861               2  likely           2      4.5       0.8
withastro/astro#7459           1  likely           1      6.6       1.8
vitejs/vite#18626              1  likely           1      5.1       1.9
withastro/astro#15904          3  possible         3      9.4       1.9
vitejs/vite#20644              1  likely           1      9.6       2.4
withastro/astro#9558           1  likely           1      6.0       1.5
vitejs/vite#21642              1  likely           1     10.3       0.9
withastro/astro#8911           1  likely           1      5.5       1.4
vitejs/vite#5714               2  likely           2      2.6       0.7
withastro/astro#6958           3  possible         3      6.3       1.7

rank 1:        11 of 21 (expected 11 of 21)
top 2:         17 of 21 (expected 17 of 21)
ranks 1 to 9:  20 of 21 (expected 20 of 21)
any rank:      20 of 21 (expected 20 of 21)
report time:   p50 1.5 s, p90 3.1 s, max 5.1 s (index excluded)
differences:   none
```

On the 21 pairs every rank equals the expected rank. The graph the report used was precise for 14 pairs, deterministic (no SCIP index) for 4 and absent for 3 (older commits of vite and astro whose indexer did not produce an index); the ranks did not change with it on these pairs. Indexing took 2 to 28 seconds for the TypeScript repositories and 192 seconds for hugo; the report took 0.7 to 5.1 seconds.

## Limits

- 30 pairs from 6 repositories: a small sample, TypeScript and Go only, and the repositories have a long history of squash merges with pull request numbers in the subject.
- For some pairs the cause is a judgment.
- Every cause is a pull request; a bug that came in with a direct push is not tested.
- The index is taken at the fix head, as the command does for a user; pull request numbers come from the local git history, not from an API.
- The timings include the load of whatever else ran on the machine.
