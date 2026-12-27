# Spike: false alarms of the weakening hits on merged pull requests

Verdict: **all three hits stay warn-only.** **Type escape** (`as any`, `as unknown as`) did not pass. The first pass read 4 of 50 labeled hits as false (8%), but a second, independent labeling pass moved one label and showed that the first pass read casts inconsistently: 5 of 50 is 10%, exactly on the line with no margin, 3 of 50 (6%) under the strictest reading, 9 of 50 (18%) under a purpose reading, and 15 of the 72 type-escape hits in the year (21%) under the first pass's own reading (29% under the purpose reading). **Removed test cases** stays warn-only (47 of 49 labeled hits false in the first pass; in the second, 49 false and 1 unsure of 50, 100% of the 49 decided: 10 re-labeled in the second pass (9 false, 1 unsure) plus 40 first-pass labels not re-labeled). **Removed assertions** stays warn-only (38 of 49 false in the first pass; in the second, 42 false, 6 real and 2 unsure of 50, 87.5% of the 48 decided: 16 re-labeled in the second pass (6 real, 8 false, 2 unsure) plus 34 first-pass `false` labels not re-labeled). All three fire on about 1% of pull requests, so the fire-rate half of the bar holds for each; the false-alarm half decides, and it does not hold with any margin for any of them: type escape sits on the line at best.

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

Labels are in `labels.json` (kind, order, repository, pull request number, path, line, label, reason class, one-line reason; no source text). The first pass is the `label` and `reason` fields and is unchanged. A second, independent labeling pass added `second` (`real`, `false` or `unsure`) and `secondReason` to the re-labeled hits, `secondStrict` for type escapes, and 22 more type-escape entries (orders 51 to 72, second pass only). Its counts are in `stats.json` under `secondPass`. I read the base and head text of every labeled hit myself, with the spec's definition: `real` = the change made the code less checked than before; `false` = moved, renamed, replaced by an equal check, generated code. When I could not say what check was lost I did not label `real`: it is `unsure` and counted in neither group. The ratio is `false / (real + false)`.

| Hit kind                 | Hits in total | Labeled | real | false | unsure | False-alarm ratio | All unsure false | All unsure real |
| ------------------------ | ------------: | ------: | ---: | ----: | -----: | ----------------: | ---------------: | --------------: |
| Type escape (first pass) |            72 |      50 |   46 |     4 |      0 |          **8.0%** |             8.0% |            8.0% |
| Removed test cases       |           120 |      50 |    2 |    47 |      1 |         **95.9%** |            96.0% |           94.0% |
| Removed assertions       |            50 |      50 |   11 |    38 |      1 |         **77.6%** |            78.0% |           76.0% |

**First pass and second pass for type escape.** The second pass labeled all 50 labeled type escapes and the 22 later ones. The purpose reading counts the second pass's 5 false plus the four test-harness hits in `vitestSetup.ts` (orders 35 to 38); 8 of 50 would be the first pass's labels plus the same four.

| Reading                                                                                           | Hits | false | real | False-alarm ratio |
| ------------------------------------------------------------------------------------------------- | ---: | ----: | ---: | ----------------: |
| First pass (as first reported)                                                                    |   50 |     4 |   46 |              8.0% |
| Second pass, same reading, one label corrected (vite #22961 `bundledDevClient.ts`: moved)         |   50 |     5 |   45 |             10.0% |
| Strict: the spec's closed list only; any newly unchecked expression is real, `.test-d.` files too |   50 |     3 |   47 |              6.0% |
| Purpose: casts in test-harness setup are false; docs theme and benchmark helper stay real         |   50 |     9 |   41 |             18.0% |
| All 72 hits, strict reading                                                                       |   72 |    11 |   61 |             15.3% |
| All 72 hits, the first pass's reading with the correction                                         |   72 |    15 |   57 |             20.8% |
| All 72, purpose reading                                                                           |   72 |    21 |   51 |             29.2% |

The sample is not short for any kind (type escape and removed test cases have more than 50 hits; removed assertions has exactly 50 and all are labeled). The first 50 type escapes run to 2026-09-24 (24 excalidraw, 16 vite, 5 hono, 5 query); the first 50 removed-test-case hits run to 2026-09-12 (30 vite, 16 query, 3 excalidraw, 1 hono); the 50 removed-assertion hits cover the whole year (33 query, 12 vite, 3 excalidraw, 2 hono). The 2 unsure hits are one rewrite of a 1,900-line test file where one assertion is gone and I could not tell which, and one deleted test that its commit calls stale where I did not check the behavior it covered.

### Verdict by the bar

| Hit kind           | False alarms at most 1 in 10?                                                                        | Fires on fewer than 5 in 100? | Verdict         |
| ------------------ | ---------------------------------------------------------------------------------------------------- | ----------------------------- | --------------- |
| Type escape        | no: 10% on the line with no margin, 15% to 29% over all 72 hits (strict 15%, mixed 21%, purpose 29%) | yes (1.22%)                   | stays warn-only |
| Removed test cases | no (95.9%)                                                                                           | yes (1.25%)                   | stays warn-only |
| Removed assertions | no (77.6%)                                                                                           | yes (1.06%)                   | stays warn-only |

## Findings

### 1. The three most common `false` reasons per kind, and one rule each

**Type escape (first pass: 4 false; second pass: 5 false of the first 50, 10 more false in the next 22):** a type-test file `*.test-d.tsx` that the test-file check does not recognize (2: the cast builds a stub value for a type assertion), code moved from another path in the same pull request (1), a cast on the unreachable branch of an exhaustiveness check where the change adds a `never` check (1).

In the second pass the largest false group is a cast that leaves one file and appears in another file of the same change (cross-file moves: for example the same global cast leaving the main client file and appearing in a new client file, and four test-harness casts that moved from one setup file to another). The rest are stubs in type-test files and one cast replaced by a stronger one.

- Rules: treat `.test-d.` and `.spec-d.` as test paths (removes 2 of the 4 first-pass false alarms and 0 real ones, `rule-check.ts`), and treat a cast that leaves one file and appears in another file of the same change as a move, not a new escape. Neither is in the detector today, and the second rule has not been measured.

**Removed test cases (47 false):**

1. `test.skipIf(...)(` or `test.runIf(...)(` wrapping an existing test (20): the call pattern counts `test(`, `test.skip(`, `test.only(` and a few dotted forms, not `skipIf`/`runIf`, so wrapping a test in a condition looks like removing it. Almost all come from vite pull requests that enable a new test mode and skip the cases that mode does not support; the tests still run in the original mode.
2. Test cases moved to another file or to a type-test file in the same pull request (13): the same titles show up again as added lines.
3. Tests removed together with the code they cover, in the same pull request (5); then three parametrized rewrites, three redundant or covered-elsewhere removals (per the commit message), one already-skipped test deleted, one wrapper test replaced by an equal or stronger check (the rule tester still runs the cases), and one other (a wrapper block removed with only a placeholder test dropped).

- Rule: count `skipIf(...)` and `runIf(...)` forms as test cases. Measured on the 50 labeled hits: the rule stops **19** of the 47 false alarms from firing as removed test cases and **0** of the 2 real ones, and the one unsure hit stays (`rule-check.ts`). One of those 19 then fires as a removed-assertion hit instead, unless the `expect.poll(` rule below is also applied, so the net removal is **18**. `rule-check.ts` counts test cases with the new rule when it checks removed assertions, so its removed-assertion numbers include this shift. The pattern as written, `skipIf([^()]*)`, also misses calls whose argument has parentheses, such as `skipIf(isBuild())`. With the rule the ratio would be 28 false of 30 labeled (93%), still far above the bar.

**Removed assertions (38 false):**

1. An assertion replaced by an equal or stronger one (21): for example loose existence checks replaced by exact value checks, a pair of matchers merged into one, array reads replaced by the same sequence read from rendered text.
2. The poll form `expect.poll(...)` (5): `expect(await x)` rewritten to `await expect.poll(() => x)`, which the assertion pattern (`expect(`) does not count.
3. A redundant check dropped (4: for example "second item is falsy" after "length is 1"); assertions on a field the pull request removed (4).

- Largest group is the first. No cheap rule removes it: a same-subject rule (a removed assertion counts only if no assertion on the same expression remains) drops 13 false alarms but also **5 of the 11 real ones**, so it is not usable. The cheapest safe rule is to count `expect.poll(` as an assertion: 4 false alarms removed, 0 real ones (5 hits use the poll form; one of them still fires on another change).

### 2. What the three kinds have in common

Test-file hits are noisy because the detector counts text, and the pull requests that touch tests most are the ones that restructure them (moves, wrappers, table-driven rewrites, large removals of a feature with its tests). Type escapes are added code, so they are noisy only where the file is a type test or the code moved.

### 3. Why the first pass looked like a pass, and why it does not hold

The first pass read 4 of 50 type escapes as false and 46 as real, and reported 8%, inside the bar of 1 in 10. A second, independent labeling pass found four problems.

1. **One label moved.** The cast at vite #22961 `packages/vite/src/client/bundledDevClient.ts:47` is the same global cast that left `client.ts` in the same pull request (checked by reading the diff through git). It is a move, so its label is `false`. That makes 5 false of 50, exactly 10%: on the line, with no margin. The first pass's sentence that the margin is one label was wrong.
2. **The labels were not read consistently.** Casts in type-test `.test-d.` files were labeled false (stubs) while casts in four `playground/vitestSetup.ts` test-harness lines were labeled real, though the same reasoning covers both. The ratio depends on the reading: **strict** (the spec's closed list: any newly unchecked expression is real, `.test-d.` files included) gives 3 of 50 (6%); **the first pass's mixed reading with the correction** gives 5 of 50 (10%); a **purpose** reading (test-harness casts false; the docs theme and the benchmark helper real) gives 9 of 50 (18%), and 21 of 72 (29%) over all 72, which adds orders 54 and 70. Which reading the maintainers want decides whether the hit passes, and only the strict one has margin.
3. **The first 50 are an artifact of the date window.** The second pass also labeled the 22 type-escape hits after the first 50, in one quick pass: 10 are false (four moved from `vitestSetup.ts` to `vitestSetupUtils.ts`; three moved across files in excalidraw #12237, vite #21626 and excalidraw #11601; one cast replaced by a stronger one in query #12649; two `.test-d.` stubs). Over all 72 hits the ratio is 11 of 72 (15%) strict, 15 of 72 (21%) on the mixed reading and 21 of 72 (29%) on the purpose reading. Cross-file moves are the largest false group and the first 50 are front-loaded (24 of them are from excalidraw). With 4 false of 50 the one-sided 95% upper bound is 17.4% (19.2% is the two-sided bound), so 50 labels could not rule out a ratio above the bar.
4. **The two test kinds fail by a wide margin on either labeling.** Of the 10 removed-test-case labels re-labeled (both `real`, the `unsure`, and every tenth) 8 agreed; excalidraw #10824 `clipboard.test.ts` and query #11260 `hydration.test.tsx` are tests removed together with the code they covered, so `false`, which moves that kind to 49 false and 1 unsure of 50 (100% of the 49 decided): 10 re-labeled in the second pass (9 false, 1 unsure) plus 40 first-pass labels not re-labeled. Of the 16 removed-assertion labels re-labeled (all 11 `real`, the `unsure`, and every tenth) 11 agreed; vite #21608 `js-sourcemap.spec.ts` (two branches unified into one check that runs in both modes), query #10806 (covered by another test file, per the commit) and query #11739 and #11740 (tests of an identity function, low confidence) are `false`, and query #11762 is `unsure`. That moves removed assertions to 42 false, 6 real, 2 unsure: 42 of 48 (87.5%), or 40 of 48 (83.3%) if the two low-confidence labels are kept real. Of the 50, 16 were re-labeled in the second pass (6 real, 8 false, 2 unsure) plus 34 first-pass `false` labels not re-labeled.

What the 8% did say: of 50 new casts, 4 were not a new unchecked spot. It did not say that 46 of 50 casts were bad code. The spec's `false` list (moved, renamed, replaced by an equal check, generated) does not include "the cast is acceptable", and the first pass followed it, so many of the `real` casts are the least bad way to express something (a global, a DOM event name, a legacy field). A maintainer who reads "false alarm" as "the author did not need to be told" would label many of them differently.

### 4. Data soundness (checked in the second pass)

- Using the merge commit against its first parent is right for these repositories: on first-parent history there are no true merge commits in three of the four repositories and 3 in hono, and all 50 labeled heads have one parent.
- Excluding the 117 pull requests of more than 100 files cannot move the pooled fire rate past 5%: if all 117 had a hit, type escape would be (45 + 117) / (3,685 + 117) = 4.3%.
- "The first 50 in date order" is met but front-loaded: 24 of the first 50 type escapes are from excalidraw.
- Per repository, excalidraw's type-escape rate is the closest to the line: 15 of 331 (4.5%) in the data files (`hits.json`, `stats.json`, the table above); if the one excluded excalidraw pull request (over 100 files) also had a hit, it would be 16 of 332 (4.8%). This report uses the data files' figure. Either is under 5%, with little room.
- The per-repository fire rates for all three kinds are in the table under Results.

### 5. Things that make me unsure of a number

- The first pass had one labeler. A second, independent pass labeled all 50 type escapes and the 22 later ones (the 22 only once and quickly), and re-labeled 10 removed-test-case and 16 removed-assertion labels (not all 100). The second labeler saw the first 5 first-pass type-escape labels before labeling those; the rest were labeled blind. The labels for the two test kinds lean on the commit titles and on matching titles of removed and added tests; the removed-assertion labels lean on reading the changed lines. The list of what I based each on is the one-line reason in `labels.json`.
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
- `labels.json`: 172 entries: the 150 first-pass labels (`label`, `reason`), second-pass fields (`second`, `secondReason`, `secondStrict`) on the re-labeled ones, and type-escape orders 51 to 72 with second-pass fields only.
- `rule-check.ts`: the rule effects of Findings 1 (analysis only; it does not change the detector).
- A rerun later gives the same pull requests of the window (the window is fixed); the clones' default branch only needs to contain those merge commits. The counts of `hits.json` are from the run of 2026-12-25 and were identical on two runs.

## Recommended next steps

No hit passed, so there is no follow-up issue that removes `soft`. Instead:

1. Keep `soft` on all three hits.
2. Add `.test-d.` and `.spec-d.` as test paths.
3. Add a rule that a cast which leaves one file and appears in another file of the same change is a move, not a new escape.
4. Count the `skipIf(...)(` and `runIf(...)(` forms of a test case, with an argument pattern that allows parentheses, and count `expect.poll(` as an assertion.
5. Measure again on a fresh sample (a different window or other repositories), with two labelers working independently and one reading of "real" fixed before they start.

Facts for whoever later removes `soft` from a hit (each checked in the code at `5cb6ca96`):

- Without `soft` the hit follows `checks.suppressions` and can block when that is set to `block`; `packages/cli/src/check/levels.ts` (about line 28) holds soft suppression findings at `warn`.
- `soft` also gates the generated-file and ignore-list filters (`packages/cli/src/hooks/suppressions.ts`, about lines 57 to 60, and `packages/cli/src/check/run.ts`, about line 341), so those filters would have to be kept another way.
- The message format differs for soft hits (`packages/cli/src/hooks/findings.ts`, about line 359).
- Suppressions skip the precision bar (`packages/core/src/rules/modes.ts`, about line 33), so a `block` mode is never downgraded for them by the bar.
- A soft hit is never Required in CI (`packages/cli/src/hooks/required.ts`, about lines 14 and 15).
- `docs/SPEC.md` section 14, the "Two more hits" text, would need rewording.

## Rerun after the rules (#490)

Run on 2026-12-27 with the same `collect.ts`, repositories and window, before and after the changes: type tests (`*.test-d.*`, `*.spec-d.*`) are test files, a cast moved between files of one pull request is no hit (`collect.ts` now applies `movedCasts`), and `skipIf`, `runIf`, `xit`, `failing` and `expect.poll(` are counted. The "before" run (`8a279a58`) gave the same 242 hits as `hits.json`. The rules were chosen from these labeled hits, so this is not an independent measurement; no new labels were made, and the verdict (all three warn-only) is unchanged.

| Hit kind           | Hits before and after | Pull requests before and after | Labels used                          | Precision before and after | Recall of the labeled real hits |
| ------------------ | --------------------: | -----------------------------: | ------------------------------------ | -------------------------- | ------------------------------- |
| Type escape        |              72, 61   |                       45, 39   | second pass, mixed reading, all 72   | 79.2%, 93.4%               | 57 of 57                        |
| Type escape        |              72, 61   |                       45, 39   | second pass, mixed reading, first 50 | 90.0%, 95.7%               | 45 of 45                        |
| Type escape        |              72, 61   |                       45, 39   | strict reading, all 72               | 84.7%, 93.4%               | 57 of 61                        |
| Removed test cases |             120, 97   |                       46, 40   | first pass, first 50                 | 4.1%, 6.7%                 | 2 of 2                          |
| Removed assertions |              50, 46   |                       39, 35   | first pass, first 50                 | 22.4%, 24.4%               | 11 of 11                        |

- The four real hits lost under the strict reading are casts in type-test files: query #10510 `queryOptions.test-d.tsx` (lines 290, 304) and query #11736 `queryOptions.test-d.ts` (lines 303, 317).
- Five hits are new and unlabeled: four are one removed test case each in a type-test file (query #11507 and #11572), now that those files are test files; one is vite #24056, where a deleted `skipIf` test is now a removed test case instead of a removed assertion.
- Nine unlabeled removed-test-case hits also went away. All nine are tests wrapped in `skipIf` or `runIf`.
