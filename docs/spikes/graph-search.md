# Spike: answering searches from the graph (#470)

**Verdict: not given yet.** It is left to review. The two timing bars have not been measured: the machine was too loaded
for official numbers.

## The four bars

All four must pass; a bar that is not measured does not pass.

| Bar                                             | Needed                                 | Measured                      | Passed                      |
| ----------------------------------------------- | -------------------------------------- | ----------------------------- | --------------------------- |
| Share of search calls that are one indexed name | at least 0.20, over at least 500 calls | 0 of 12 calls (0.00)          | no: the sample is too small |
| Completeness, pooled over 50 names              | at least 0.90                          | 292 of 4185 code lines (0.07) | no                          |
| Cost on                                         | at most 300 ms median and 600 ms p95   | not measured                  | pending                     |
| Cost off                                        | at most 20 ms per search               | not measured                  | pending                     |

## Method

The script, the 50 names, the bars and the minimum of 500 calls were committed before any session data was read
(`scripts/spikes/graph-search/`). `results.json` holds counts, shares, dates and timings only. No pattern, command,
path, prompt or session id leaves the script, and no transcript was opened by hand.

The index is of commit `8a279a58`, built from a clean clone with inferred edges (no SCIP indexer).

### Share

Source: sessions on this repository, 2026-12-06 to 2026-12-25: 38 sessions with a call that
runs `grep` or `rg` or uses a search tool, in 681 transcript files (sub-agents included).

- A search call is a `Grep` or `Glob` tool call, or a `Bash` call that runs `grep` or `rg` as one simple command: no
  pipe, `;`, `&&`, `||`, second line or substitution. Redirections and variable assignments are allowed. A hook can
  answer only this kind.
- It counts for the share when its pattern is one identifier that is exactly the name of an indexed symbol.
- A call counts only when its working directory is in a checkout of this repository, decided by the `origin` remote.
  A directory that no longer exists counts only when it is known to have held such a checkout.
- Dropped: 617 calls from other directories and 8 from directories that are gone
  and unknown. 12 repeated calls counted once, 2 lines did not parse.
- Sessions recorded under a former project name were left out. Claude Code deletes old transcripts, so the window is
  what was still on disk.

| Kind of call                                                                 | Calls                             |
| ---------------------------------------------------------------------------- | --------------------------------- |
| Search calls (the denominator)                                               | 12: 0 `Grep`, 0 `Glob`, 12 `Bash` |
| Of those, one plain identifier                                               | 1                                 |
| Of those, the name of an indexed symbol                                      | 0                                 |
| Outside the bar: `grep` or `rg` chained, piped or substituted, reading files | 6586                              |
| Outside the bar: `grep` or `rg` only filtering the output of another command | 2946                              |

Almost every `grep` or `rg` run in these sessions is part of a longer command, so a hook that answers simple commands
would see very little of the search traffic here. The split rests on the script's own reading of shell commands, which
is tested on made-up commands only.

### Completeness

- Names: all distinct identifier names of the index, sorted, shuffled with seed 470, the first 50.
- Grep side: `rg -n -w -F <name>` on the clean clone. A line is code when a whole-word use of the name is outside
  comments and strings. Comment or string lines (1424) and document lines (788) are counted apart.
- Graph side: every symbol of that name, and every node with an edge into one (not `contains` or `similar_to`). A line
  is covered when it is inside a definition or a caller. A file that uses the symbol at module level covers only the
  lines outside all of its symbols.
- Missed code lines that are an import or a re-export: 31.

One name, `push`, has 3620 of the 4185 code lines: it is also a common method name. Without it the
figure would be 241 of 565 (0.43), still under the bar. The bar is the pooled figure above.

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

The timing part is written and runs (`run.ts cost --smoke` checks that each command does what it should); no timing
was recorded. It times, 50 runs each, through `sh -c` as a hook is started:

1. The prototype hook (`hook.ts`, bundled): read the input, open the index, check for stale files, answer. It is lighter
   than the plugin's CLI, so the figure is a lower bound.
2. Off, a: the present launcher starting Node (`plugin/bin/codeplumb hook post-tool-use`, which has nothing to do).
3. Off, b: `hook-off.sh`, which exits when the marker file is missing.
4. Off, c: no hook registered, which costs nothing; a bare shell is timed as the floor.

**The off switch to measure:** a marker file, `$CLAUDE_PROJECT_DIR/.codeplumb/pre-search`, tested by the shell
launcher before Node starts. Claude Code sets `CLAUDE_PROJECT_DIR` to the directory the session started in. An
untracked marker is not in a new worktree, so each worktree would need its own.

## What could make the numbers wrong

- **Fixtures are in the index.** Several of the 50 names are generated fixture symbols, and a search for a short common
  name such as `push` counts as a symbol lookup.
- **One index, many states.** Sessions ran on other commits; a name added or renamed since then does not match.
- **Inferred edges.** With a SCIP indexer the callers can differ.
- **Two symbols with one name** are answered together: the graph cannot tell which one a search means.
- **Stale index.** A hook answers from the last index; the prototype only says how many files changed since.
- **Generated files** that `rg` reads and the index leaves out count as misses.
