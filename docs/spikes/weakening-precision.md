# Spike: false alarms of the weakening hits on merged pull requests

Verdict: **type escape** (`as any`, `as unknown as`) passes the bar as labeled (4 of 50 false, 1.22% of pull requests) and may leave warn-only, with a caveat about how "real" was read (see Findings 3). **Removed test cases** stays warn-only (47 of 49 labeled hits false). **Removed assertions** stays warn-only (38 of 49 labeled hits false). All three fire on about 1% of pull requests, so the fire-rate half of the bar holds for each; the false-alarm half decides.

Question (issue #462, part of #460): how often is each of the three soft weakening hits of `detectSuppressions` (spec section 14, "Suppressions") a false alarm on real merged pull requests, and may it stop being warn-only?

## The bar (fixed before the run)

A hit may leave warn-only when both hold:

- at most 1 in 10 labeled hits is a false alarm (the same shape as the duplicate-alert budget in `docs/SPEC.md` section 17: under 1 in 10 hook alerts false, alerts on under 5% of edits);
- it fires on fewer than 5 in 100 pull requests.

Otherwise it stays warn-only. The bar was not changed after any number was seen.

## Setup

- Code base: `origin/main` at `5cb6ca96` (has the three hits, #461), built with `pnpm install --frozen-lockfile && pnpm build`. The script calls the built `detectSuppressions` from `packages/core/dist`. No product code and no detector changed.
- Run on 2026-12-25. Window: pull requests merged 2025-12-25 to 2026-12-25 (UTC).
- Hit kinds (the three `soft` hits): `type-escape` (the labels `as any` and `as unknown as`, skipped in test files), `tests-removed` (a test file with fewer test cases at the head than at the base), `assertions-removed` (same file, fewer assertions, reported only when the test cases did not drop).

### The four repositories (chosen before any hit was looked at)

Chosen from the merged-pull-request counts of the window (GitHub search counts only) and the kind of project. Each is public, open-source, mainly TypeScript, active, and has at least 200 merged pull requests in the 12 months. The four are deliberately different: a web framework, a build tool, a data library with many framework adapters, and an end-user application. None was swapped after the run. (One candidate, a scheduling application, was dropped before any scan because its repository name no longer resolved in the search; it was replaced by the application below.)

| Repository              | Kind        | Merged in window | Commit range scanned (first to last merge commit)      | Why                                                  |
| ----------------------- | ----------- | ---------------- | ------------------------------------------------------ | ---------------------------------------------------- |
| `honojs/hono`           | framework   | 437              | `d8ea652ab9` (2025-12-25) to `4e045df87f` (2026-12-24) | Small, strict TypeScript, heavy type-level code      |
| `vitejs/vite`           | build tool  | 1,290            | `d5412ef4c4` (2025-12-25) to `744c1c3c6a` (2026-12-25) | Large tool, many playground and test files           |
| `TanStack/query`        | library     | 2,013            | `23f636c674` (2025-12-26) to `d3ecd59d50` (2026-12-25) | Monorepo with many framework adapters and type tests |
| `excalidraw/excalidraw` | application | 333              | `e95222ed32` (2025-12-28) to `c2afe49b0c` (2026-12-22) | UI application, React class and hook code            |

### Data and exact method

- Pull requests: `gh pr list -R <repo> --state merged --search "merged:<window>"` with `number,mergedAt,mergeCommit,baseRefName,changedFiles`. GitHub search returns at most 1,000 results per query, so the window is cut into two-month slices (each below the cap); the slice totals equal the search counts above.
- Clones: `git clone --bare --filter=blob:none`; read only through `git diff-tree`, `git rev-parse`, `git fetch` of blobs and `git cat-file`. Nothing from those repositories was installed, built or run.
- **Base and head.** Head is the pull request's merge commit on the default branch; base is its first parent (`<merge>^1`). For a squash merge, which all four projects use for nearly every pull request, that is exactly the pull request's change; for a real merge commit it is the net change of the merge. Files are compared by path (`diff-tree --no-renames`), as the product does (`reader.read(path)` against the head text): a renamed file is a deleted file plus a new file.
- Skipped, and counted: pull requests whose base branch is not the default branch (release branches such as hono `v5`, vite `v7`, query `v4` and `v6`, pre-release and stacked feature branches; their merge commits are not on the default branch, so base and head would be wrong or missing; 271 in total), pull requests of more than 100 changed files (by GitHub's count or by the diff).
- Only JavaScript-family paths (`.js .jsx .ts .tsx .mjs .cjs .mts .cts .vue .svelte`) are read; `detectSuppressions` is called on the base and head text of each. Deleted files give no soft hit.

| Repository | Merged | Not on default branch | Over 100 files | **Scanned** | Diff file count differs from GitHub's (1) |
| ---------- | -----: | --------------------: | -------------: | ----------: | ----------------------------------------: |
| hono       |    437 |                    84 |              2 |     **351** |                                         1 |
| vite       |  1,290 |                    69 |              2 |   **1,219** |                                        14 |
| query      |  2,013 |                   117 |            112 |   **1,784** |                                        42 |
| excalidraw |    333 |                     1 |              1 |     **331** |                                        11 |
| **Pooled** |  4,073 |                   271 |            117 |   **3,685** |                                        68 |

(1) 68 of 3,685 (1.8%) pull requests: the first-parent diff of the merge commit does not have the same number of files as GitHub's `changedFiles`. Likely causes are pull requests that were rebased or updated with the base branch before merging, or commits that landed with the squash. The scan uses the first-parent diff for all of them.

## Results

Command output of the run: 242 soft hits in 3,685 pull requests (`hits.json`).

### Fire rate (all scanned pull requests, pull requests with at least one hit of the kind)

| Repository | Scanned | Type escape    | Removed test cases | Removed assertions |
| ---------- | ------: | -------------- | ------------------ | ------------------ |
| hono       |     351 | 6 (1.7%)       | 4 (1.1%)           | 2 (0.6%)           |
| vite       |   1,219 | 16 (1.3%)      | 20 (1.6%)          | 12 (1.0%)          |
| query      |   1,784 | 8 (0.4%)       | 17 (1.0%)          | 22 (1.2%)          |
| excalidraw |     331 | 15 (4.5%)      | 5 (1.5%)           | 3 (0.9%)           |
| **Pooled** |   3,685 | **45 (1.22%)** | **46 (1.25%)**     | **39 (1.06%)**     |

All three are under 5 in 100 pooled. One repository, excalidraw, is at 4.5% for type escapes, still under 5 but near it. Hits in total: 72 type escapes, 120 removed-test-case hits, 50 removed-assertion hits.

### Labels (first 50 per kind in date order across the four repositories)

Labels are in `labels.json` (kind, order, repository, pull request number, path, line, label, reason class, one-line reason; no source text). I read the base and head text of every labeled hit myself, with the spec's definition: `real` = the change made the code less checked than before; `false` = moved, renamed, replaced by an equal check, generated code. When I could not say what check was lost I did not label `real`: it is `unsure` and counted in neither group. The ratio is `false / (real + false)`.

| Hit kind           | Hits in total | Labeled | real | false | unsure | False-alarm ratio | All unsure false | All unsure real |
| ------------------ | ------------: | ------: | ---: | ----: | -----: | ----------------: | ---------------: | --------------: |
| Type escape        |            72 |      50 |   46 |     4 |      0 |          **8.0%** |             8.0% |            8.0% |
| Removed test cases |           120 |      50 |    2 |    47 |      1 |         **95.9%** |            96.0% |           94.0% |
| Removed assertions |            50 |      50 |   11 |    38 |      1 |         **77.6%** |            78.0% |           76.0% |

The sample is not short for any kind (type escape and removed test cases have more than 50 hits; removed assertions has exactly 50 and all are labeled). The first 50 type escapes run to 2026-09-24 (24 excalidraw, 16 vite, 5 hono, 5 query); the first 50 removed-test-case hits run to 2026-09-12 (30 vite, 16 query, 3 excalidraw, 1 hono); the 50 removed-assertion hits cover the whole year (33 query, 12 vite, 3 excalidraw, 2 hono). The 2 unsure hits are one rewrite of a 1,900-line test file where one assertion is gone and I could not tell which, and one deleted test that its commit calls stale where I did not check the behavior it covered.

### Verdict by the bar

| Hit kind           | False alarms at most 1 in 10? | Fires on fewer than 5 in 100? | Verdict             |
| ------------------ | ----------------------------- | ----------------------------- | ------------------- |
| Type escape        | yes (8.0%; 4 of 50)           | yes (1.22%)                   | may leave warn-only |
| Removed test cases | no (95.9%)                    | yes (1.25%)                   | stays warn-only     |
| Removed assertions | no (77.6%)                    | yes (1.06%)                   | stays warn-only     |

## Findings

### 1. The three most common `false` reasons per kind, and one rule each

**Type escape (4 false):** a type-test file `*.test-d.tsx` that the test-file check does not recognize (2: the cast builds a stub value for a type assertion), code moved from another path in the same pull request (1), a cast on the unreachable branch of an exhaustiveness check where the change adds a `never` check (1).

- Rule: treat `.test-d.` as a test file. Removes 2 of the 4 false alarms and 0 of the 46 real ones (`rule-check.ts`).

**Removed test cases (47 false):**

1. `test.skipIf(...)(` or `test.runIf(...)(` wrapping an existing test (20): the call pattern counts `test(`, `test.skip(`, `test.only(` and a few dotted forms, not `skipIf`/`runIf`, so wrapping a test in a condition looks like removing it. Almost all come from vite pull requests that enable a new test mode and skip the cases that mode does not support; the tests still run in the original mode.
2. Test cases moved to another file or to a type-test file in the same pull request (13): the same titles show up again as added lines.
3. Tests removed together with the code they cover, in the same pull request (5); then three parametrized rewrites, three redundant or covered-elsewhere removals (per the commit message), one already-skipped test deleted.

- Rule: count `skipIf(...)` and `runIf(...)` forms as test cases. Measured on the 50 labeled hits: removes **19** of the 47 false alarms, **0** of the 2 real ones, and the one unsure hit stays (`rule-check.ts`). With the rule the ratio would be 28 false of 30 labeled (93%), still far above the bar.

**Removed assertions (38 false):**

1. An assertion replaced by an equal or stronger one (21): for example loose existence checks replaced by exact value checks, a pair of matchers merged into one, array reads replaced by the same sequence read from rendered text.
2. The poll form `expect.poll(...)` (5): `expect(await x)` rewritten to `await expect.poll(() => x)`, which the assertion pattern (`expect(`) does not count.
3. A redundant check dropped (4: for example "second item is falsy" after "length is 1"); assertions on a field the pull request removed (4).

- Largest group is the first. No cheap rule removes it: a same-subject rule (a removed assertion counts only if no assertion on the same expression remains) drops 13 false alarms but also **5 of the 11 real ones**, so it is not usable. The cheapest safe rule is to count `expect.poll(` as an assertion: 4 false alarms removed, 0 real ones (5 hits use the poll form; one of them still fires on another change).

### 2. What the three kinds have in common

Test-file hits are noisy because the detector counts text, and the pull requests that touch tests most are the ones that restructure them (moves, wrappers, table-driven rewrites, large removals of a feature with its tests). Type escapes are added code, so they are noisy only where the file is a type test or the code moved.

### 3. Reading of the type-escape label, and how much the verdict depends on it

The spec's `false` list (moved, renamed, replaced by an equal check, generated) does not include "the cast is acceptable". I followed it: every new cast in application or library code that is not moved, not a test stub and not an equal replacement is `real`, because the type checker no longer checks that expression and I can name what is unchecked. So the 8% says: of 50 new casts, 4 were not a new unchecked spot. It does not say that 46 of 50 casts were bad code; many are the least bad way to express something (a global, a DOM event name, a legacy field). A maintainer who reads "false alarm" as "the author did not need to be told" would label many of the 46 differently.

Sensitivity: 6 of the 46 `real` type escapes are in documentation theme code, a benchmark helper, or a playground test setup file (not matched as test files). If those six were `false`, the ratio is 10 of 50 = 20% and the hit would stay warn-only. On the main reading the margin is one label: 5 false of 50 is 10%, still within "at most 1 in 10"; 6 is not.

### 4. Things that make me unsure of a number

- One labeler (me), one pass, no second reader. The labels for the two test kinds lean on the commit titles and on matching titles of removed and added tests; the removed-assertion labels lean on reading the changed lines. The list of what I based each on is the one-line reason in `labels.json`.
- Hits are per file, not per assertion; a hit labeled `false` can still hide one real lost check inside a large rewrite (I labeled by the net effect on the file).
- The type-escape hit line points at the first fresh occurrence; when a pull request replaces an old cast text with a new one on a different line, the reported line can be the equal replacement while the net new cast is another line (for example one hono hit). Labeled by net count.
- The first-parent diff differs from GitHub's file count on 1.8% of pull requests (table note above); a pull request that was rebased before merging can show fewer or more files than its review diff.
- The pull requests into non-default branches (271) are not scanned; when such a branch is later merged into the default branch as one merge pull request (hono #4735 is one), that merge is scanned as a single large change, and its inner pull requests are not.
- Fire rates count a pull request once per kind. A pull request that is a bot update or a one-line change counts in the denominator; there is no filter for generated or dependency-update pull requests (4,073 merged, 3,685 scanned).
- The window is one year; a different year gives different counts. The labeled first 50 are the earliest in the year, not a random sample.

## Reproduce

```sh
pnpm install --frozen-lockfile && pnpm build
mkdir -p /tmp/s462                       # any empty directory; it gets 4 blob-less bare clones and the pull request lists
pnpm tsx scripts/spikes/weakening-precision/collect.ts /tmp/s462    # needs an authenticated gh; writes hits.json and stats.json
pnpm tsx scripts/spikes/weakening-precision/rule-check.ts /tmp/s462 # needs labels.json; prints the rule effects above
```

- `scripts/spikes/weakening-precision/repos.json`: the four repositories, the window and the 100-file limit.
- `collect.ts`: clones, lists merged pull requests, reads base and head through git, calls `detectSuppressions`, writes `hits.json` (repository, pull request, merge date, merge commit, path, line, hit kind, label text; no source text) and `stats.json` (counts per repository and the commit range).
- `labels.json`: the 150 labels. `rule-check.ts`: the rule effects of Findings 1 (analysis only; it does not change the detector).
- A rerun later gives the same pull requests of the window (the window is fixed); the clones' default branch only needs to contain those merge commits. The counts of `hits.json` are from the run of 2026-12-25 and were identical on two runs.

## Follow-up for the hit that passes: type escape

Title: **Check: type escapes block under `checks.suppressions`, no longer soft-only**

Body:

> Part of #460, measured in #462 (`docs/spikes/weakening-precision.md`). On 3,685 merged pull requests of four public TypeScript projects (a framework, a build tool, a library, an application) the type-escape hit (`as any`, `as unknown as`) fired on 45 pull requests (1.22%), and 4 of the first 50 hits (8%) were false alarms, inside the bar (at most 1 in 10 false, under 5 in 100 pull requests).
>
> Change: in `packages/core/src/suppress/detect.ts`, remove `soft: true` from the two type-escape patterns so they follow `checks.suppressions` like the other suppression hits (`warn` by default, `block` when the repository sets it). Keep `skipTests: true`. In the same pull request:
>
> - make `isTestFilePath` also match type-test files (`*.test-d.*`, `*.spec-d.*`); two of the four false alarms were `*.test-d.tsx` files, and with it the measured false alarms are 2 of 50;
> - update `docs/SPEC.md` section 14 ("Suppressions"): type escapes are no longer soft; keep removed tests and removed assertions soft;
> - update the tests in `packages/core/src/suppress/detect.test.ts` and the CLI hook test that assert `soft` for a type escape.
>
> Not in scope: removed test cases and removed assertions stay soft (47 of 49 and 38 of 49 labeled hits false in #462). No new pattern.
>
> Verification: `pnpm check` exits 0; a type escape added in a non-test file reports as a normal suppression hit and blocks when `checks.suppressions` is `block`; the same line in `*.test-d.tsx` reports nothing.
>
> Note for the reviewer: the 8% depends on reading every new unchecked cast as a real hit (see the sensitivity in the report: casts in documentation, benchmark and playground helper code counted as false would give 20%). If the maintainer reads "false alarm" more widely, keep the type-escape hit soft.
