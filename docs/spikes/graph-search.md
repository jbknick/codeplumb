# Do not build: answering searches from the graph (#470)

**Why:** the share bar fails, and it fails alone. 0 of 12 search calls named an indexed symbol, and the sample is far
under the 500 calls fixed in advance. All four bars had to pass. Neither the hint (#471) nor the replacement (#472) is
to be built, and this is not to be measured again.

## The four bars

| Bar                                             | Needed                                 | Measured                       | Passed |
| ----------------------------------------------- | -------------------------------------- | ------------------------------ | ------ |
| Share of search calls that are one indexed name | at least 0.20, over at least 500 calls | 0 of 12 calls                  | no     |
| Completeness, pooled over 50 names              | at least 0.90                          | 292 of 4185 code lines (0.07)  | no     |
| Cost on                                         | at most 300 ms median and 600 ms p95   | not measured, counts as failed | no     |
| Cost off                                        | at most 20 ms per search               | not measured, counts as failed | no     |

The two cost bars were dropped on purpose: no timing can change the verdict.

## Method

The script, the 50 names, the bars and the minimum of 500 calls were committed before any session data was read
(`scripts/spikes/graph-search/`). `results.json` holds counts, shares, dates and timings only. No pattern, command,
path, prompt or session id leaves the script, and no transcript was opened by hand.

The index is of commit `8a279a58`, built from a clean clone with inferred edges (no SCIP indexer).

### Share

Source: sessions on this repository, 2026-12-06 to 2026-12-25: 38 sessions with a call that
runs `grep` or `rg` or uses a search tool, in 681 transcript files (sub-agents included).

- A search call is a `Grep` or `Glob` tool call, or a `Bash` call that runs `grep` or `rg` as one simple command: no
  pipe, `;`, `&&`, `||`, second line or substitution. Redirections and variable assignments are allowed. Counting only
  simple commands was a scope choice made before the run, not a limit of hooks. The planned hint (#471) matches `Grep`
  and `Glob` and covers no `Bash` call at all. These sessions held 0 `Grep` and 0 `Glob` calls, so the hint would never
  have fired.
- It counts for the share when its pattern is one identifier that is exactly the name of an indexed symbol.
- A call counts only when its working directory is in a checkout of this repository, decided by the `origin` remote.
  A directory that no longer exists counts only when it is known to have held such a checkout.
- Dropped: 617 calls from other directories and 8 from directories that are gone
  and unknown. 12 repeated calls counted once, 2 lines did not parse.
- Sessions recorded under a former project name were left out. Claude Code deletes old transcripts, so the window is
  what was still on disk.
- The script chose project folders before it checked the working directory, so calls made in a checkout of this
  repository by sessions started elsewhere are left out. A count made in review adds them: 3 more simple calls, 15 in
  all, still 0 naming a symbol. This changes nothing. The table below is what the script measured.

| Kind of call                                                                 | Calls                             |
| ---------------------------------------------------------------------------- | --------------------------------- |
| Search calls (the denominator)                                               | 12: 0 `Grep`, 0 `Glob`, 12 `Bash` |
| Of those, one plain identifier                                               | 1                                 |
| Of those, the name of an indexed symbol                                      | 0                                 |
| Outside the bar: `grep` or `rg` chained, piped or substituted, reading files | 6586                              |
| Outside the bar: `grep` or `rg` only filtering the output of another command | 2946                              |

Almost every `grep` or `rg` run in these sessions is part of a longer command. A count made separately in review agrees
with this split.

### Completeness

- Names: all distinct identifier names of the index, sorted, shuffled with seed 470, the first 50.
- Grep side: `rg -n -w -F <name>` on the clean clone. A line is code when a whole-word use of the name is outside
  comments and strings. Comment or string lines (1424) and document lines (788) are counted apart.
- Graph side: every symbol of that name, and every node with an edge into one (not `contains` or `similar_to`). A line
  is covered when it is inside a definition or a caller. A file that uses the symbol at module level covers only the
  lines outside all of its symbols.
- Missed import lines: the script counted 31, but it only recognizes the first line of an import or re-export, so a
  name on a later line of a multi-line import is not in that figure. A reading by hand in review gives about 40.

One name, `push`, has 3620 of the 4185 code lines. It is almost all calls of the array method of the same name (3499
lines of TypeScript hold `.push(`), which are not uses of the indexed symbols.

Two other readings, as information only: 241 of 565 code lines (0.43) without `push`, and 192 of 288 (0.67) over the
45 names that have one definition. Neither is the bar. The bar was fixed as the pooled figure over all 50 names, and it
is not met.

| Name                   | Definitions | Code lines | Covered | Score | Comment or string | Document |
| ---------------------- | ----------- | ---------- | ------- | ----- | ----------------- | -------- |
| `webUser240`           | 1           | 1          | 1       | 1.00  | 0                 | 0        |
| `inNested`             | 1           | 2          | 2       | 1.00  | 0                 | 0        |
| `symbolsOf`            | 2           | 10         | 6       | 0.60  | 0                 | 0        |
| `push`                 | 6           | 3620       | 51      | 0.01  | 139               | 56       |
| `centralDirectory`     | 1           | 3          | 3       | 1.00  | 0                 | 0        |
| `useMapView`           | 1           | 7          | 4       | 0.57  | 0                 | 0        |
| `removeOpencode`       | 1           | 3          | 2       | 0.67  | 0                 | 0        |
| `square`               | 1           | 3          | 2       | 0.67  | 12                | 11       |
| `ArchObj`              | 1           | 2          | 2       | 1.00  | 0                 | 0        |
| `TINY_MIN_H`           | 1           | 5          | 1       | 0.20  | 0                 | 0        |
| `dropBackup`           | 1           | 6          | 5       | 0.83  | 1                 | 0        |
| `OverviewFailure`      | 1           | 3          | 3       | 1.00  | 0                 | 0        |
| `MAX_LIKELY`           | 1           | 2          | 1       | 0.50  | 0                 | 0        |
| `SessionUploader`      | 1           | 7          | 4       | 0.57  | 0                 | 0        |
| `sameContext`          | 1           | 3          | 2       | 0.67  | 0                 | 0        |
| `IGreeter`             | 1           | 5          | 2       | 0.40  | 3                 | 24       |
| `webUser157`           | 1           | 1          | 1       | 1.00  | 0                 | 0        |
| `localsOf`             | 1           | 3          | 3       | 1.00  | 0                 | 0        |
| `apiUser141`           | 1           | 1          | 1       | 1.00  | 0                 | 2        |
| `slug`                 | 6           | 94         | 19      | 0.20  | 789               | 410      |
| `sortEdges`            | 1           | 6          | 3       | 0.50  | 0                 | 0        |
| `C`                    | 1           | 47         | 12      | 0.26  | 143               | 159      |
| `traced`               | 1           | 3          | 1       | 0.33  | 1                 | 3        |
| `webUser001`           | 1           | 1          | 1       | 1.00  | 0                 | 0        |
| `ExecResult`           | 1           | 15         | 5       | 0.33  | 0                 | 0        |
| `RefGraph`             | 1           | 2          | 2       | 1.00  | 0                 | 0        |
| `ringFocus`            | 1           | 6          | 5       | 0.83  | 1                 | 0        |
| `webUser176`           | 1           | 1          | 1       | 1.00  | 0                 | 0        |
| `classifyMove`         | 1           | 2          | 2       | 1.00  | 0                 | 0        |
| `shape`                | 2           | 149        | 7       | 0.05  | 324               | 93       |
| `Setup`                | 1           | 2          | 2       | 1.00  | 9                 | 30       |
| `apiUser223`           | 1           | 1          | 1       | 1.00  | 0                 | 0        |
| `findWords`            | 1           | 7          | 7       | 1.00  | 0                 | 0        |
| `SiteGroup`            | 1           | 2          | 2       | 1.00  | 0                 | 0        |
| `DeepPartial`          | 1           | 3          | 3       | 1.00  | 0                 | 0        |
| `startOrReuseExplorer` | 1           | 10         | 8       | 0.80  | 0                 | 0        |
| `changedPolicyFiles`   | 1           | 2          | 2       | 1.00  | 0                 | 0        |
| `withoutGithubTokens`  | 1           | 9          | 5       | 0.56  | 0                 | 0        |
| `readCatches`          | 1           | 51         | 43      | 0.84  | 0                 | 0        |
| `makeUploader`         | 1           | 22         | 22      | 1.00  | 0                 | 0        |
| `RefreshTeamCache`     | 1           | 5          | 5       | 1.00  | 0                 | 0        |
| `optBool`              | 2           | 24         | 17      | 0.71  | 0                 | 0        |
| `stockCount`           | 1           | 3          | 3       | 1.00  | 0                 | 0        |
| `LOOKUP_LIMIT_MS`      | 1           | 4          | 1       | 0.25  | 1                 | 0        |
| `planGrok`             | 1           | 3          | 1       | 0.33  | 0                 | 0        |
| `SiteInfo`             | 1           | 7          | 7       | 1.00  | 0                 | 0        |
| `THROWAWAY_FLAG`       | 1           | 9          | 1       | 0.11  | 0                 | 0        |
| `probeRecall`          | 1           | 5          | 5       | 1.00  | 1                 | 0        |
| `collectTypeSites`     | 1           | 2          | 2       | 1.00  | 0                 | 0        |
| `apiUser250`           | 1           | 1          | 1       | 1.00  | 0                 | 0        |

### Cost

Not measured; both bars count as failed. The timing code is in the folder (`run.ts cost`, `hook.ts`, `hook-off.sh`) and
was only checked to run (`--smoke`, which records nothing).

The off switch is a proposal with no measured cost: a marker file, `$CLAUDE_PROJECT_DIR/.codeplumb/pre-search`, tested
by the shell launcher before Node starts. Claude Code sets `CLAUDE_PROJECT_DIR` to the directory the session started
in. An untracked marker is not in a new worktree, so each worktree would need its own.

## A lesson for a later bar

Draw names that have one definition, count real references to the symbol instead of every whole-word match, and report
the median of the per-name scores.

## What could make the numbers wrong

- **Fixtures are in the index.** Several of the 50 names are generated fixture symbols, and a search for a short common
  name such as `push` counts as a symbol lookup.
- **One index, many states.** Sessions ran on other commits; a name added or renamed since then does not match.
- **Inferred edges.** With a SCIP indexer the callers can differ.
- **Two symbols with one name** are answered together: the graph cannot tell which one a search means.
- **Stale index.** A hook answers from the last index; the prototype only says how many files changed since.
- **Generated files** that `rg` reads and the index leaves out count as misses.
