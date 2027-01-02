# Case-study harness

`pnpm eval:case-study` runs the same measurements on every repo of `repos.json`, so two builds or two batches of
case studies can be compared number for number. The reports in `docs/verification/` quote its output.

```sh
pnpm build
pnpm eval:case-study --label <name>                       # every repo, this build
pnpm eval:case-study --label <name> --cli <path>/cli.js   # another build, such as a release
pnpm eval:case-study --label <name> --only trpc immich
pnpm eval:case-study --label <name> --compare <dir>/v0.24.1/summary.json   # exit 1 on a regression
```

`--label` cannot be `.` or `..` or hold a path separator.

## Comparing

The baseline is read before any repo runs. Exit 0: no regression. Exit 1: a regression. Exit 2: invalid input,
including a baseline that is missing, unreadable, has the run's own label or folder, or holds none of the repos to
run. A repo the baseline lacks is listed as `not in baseline`. Both runs are scored again from their saved numbers.

## Unmeasured results

A score or number the run could not measure is `null` (`-` in `summary.md`), and the reason is in the repo's
`errors` when a call failed:

- A failed `review`, `tests` or `origin` call gives no result; a failed `origin` is not a miss.
- A failed edit hook gives no hook time, and with no hook time there is no speed score.
- With no measured test selection there is no actionability score.
- When a repo has a recipe and it gave no graph, there is no precision, vertical or actionability score: they are
  not taken from the no-recipe graph.

Measured in the baseline and not in this run is a regression. Not measured in the baseline is left out of the
comparison and printed as `skipped`.

Clones live in `$CODEPLUMB_OSS_DIR/case-studies/` (default `~/Dev/codeplumb-oss`), runs in
`$CODEPLUMB_OSS_DIR/case-study-runs/<label>/`: one JSON file per repo, `summary.json` and `summary.md`. Nothing is
written into this repository.

## What one run does, per repo

1. Checks out the pinned commit in a clone with full history and deletes `.codeplumb/`.
2. Runs `codeplumb init` into an empty data folder: the cold index time and the peak memory of the largest process.
3. Reads the graph with no recipe: endpoints, endpoints with a handler, tables, endpoints that reach a table.
4. Copies `recipes/<repo>.recipe.json`, adopts and commits it in the clone, indexes again and reads the same numbers.
5. Measures recall against the ground truth named in `repos.json`.
6. For each fix commit: `review`, `tests --mode safe` and `origin`.
7. Edits one source file twice and times the edit hook after each edit.
8. Reads the duplicate totals and writes a sample of at most 20 groups to label.

## Rules for a batch

- **Baseline is a release tag.** Run the harness with `--cli` of the last release first, then with the build under
  test and `--compare`. A report's "before" column is the release run, never "the build when the problem was found".
- **Every repo, every batch.** A batch reruns all repos, so a fix for one repo cannot quietly break another.
- **Indexers installed.** `codeplumb doctor --deps` must pass for every language of a repo before it is scored. A
  language reported as anything but `ok` costs a precision point.
- **Recipes are committed here.** A recipe changed during a study is changed in `recipes/`, in the same pull
  request as the report that quotes it.
- **Hold-out repos stay untouched.** A `held-out` repo has no recipe and no fix is ever written against it. It shows
  what a new user gets, and whether a threshold tuned on the study repos holds elsewhere. Once a fix targets a
  hold-out repo, change its role to `study` and add a new hold-out.
- **Fixes and reports in separate pull requests.** One pull request per class of fix, each with its regression test.
  The report comes last and only quotes harness output.
- **Scores come from the rubric below**, computed by the harness. Nobody assigns a score by hand.

## Ground truth

| Field of `repos.json`     | Measures                                                                     |
| ------------------------- | ---------------------------------------------------------------------------- |
| `recall.openapi`          | Operations of the repo's own OpenAPI file that are endpoints in the graph    |
| `recall.routeFiles`       | Files matching the pattern that declare at least one endpoint                |
| `recall.prismaSchemas`    | `model` declarations of the matching Prisma schemas against the tables found |
| `fixes[].introducedBy`    | The labelled cause of a fix (commit id prefixes or `pr:<n>`), for `origin`   |
| `labels/<repo>.dups.json` | `{ "<cluster id>": true or false }` for the sampled duplicate groups         |

Test selection needs no label: the test files a fix commit itself changed must be in the selection.

`labels/origin.json` records how each `introducedBy` was found: from git history alone, without CodePlumb output, with
the evidence and a confidence. Labels of low confidence, and fixes judged not to be bug fixes, are left out of
`repos.json`. A lead counts as a hit when it matches any listed cause.

A fix with no `introducedBy` and a repo with no duplicate labels are reported as unlabelled and do not move a score.

## Rubric

Each area is 1 to 5.

**Precision and recall.** The mean recall over the repo's ground-truth checks: 0.98 or more is 5, 0.90 is 4, 0.75
is 3, 0.50 is 2, less is 1. With no ground truth the area starts at 3. One point off for each of: a language whose
precise indexer did not report `ok`; parse errors in more than 1% of files; labelled duplicate precision under 0.90
(with at least 10 labels).

**Vertical completeness.** `0.4 × endpoints with a handler + 0.6 × endpoints that reach a table`, both as shares of
all endpoints: 0.90 is 5, 0.75 is 4, 0.50 is 3, 0.25 is 2, less is 1. No endpoints is 1. A repo with no tables can
earn at most 3. Reported twice: with the committed recipe (V) and with no recipe (V0).

**Speed and reliability.** Cold index seconds per 1,000 files, and the slower of the two edit-hook calls:

| Score | Cold index per 1,000 files | Edit hook |
| ----- | -------------------------- | --------- |
| 5     | 15 s or less               | 500 ms    |
| 4     | 30 s                       | 1,000 ms  |
| 3     | 60 s                       | 1,500 ms  |
| 2     | slower than either         |           |
| 1     | `init` failed              |           |

**Actionability.** The widest test selection among the repo's fixes, as a share of all tests: 10% or less is 5, 25%
is 4, 50% is 3, more is 2. At most 2 when a selection misses a test file the fix changed. One point off when a
selection has no command, and one when fewer than half of the labelled fixes have their cause as the first lead.
