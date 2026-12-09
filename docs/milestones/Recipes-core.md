# Recipes core

## Gate

Issue #103. `pnpm eval:recipe-gate` (`scripts/eval-recipe-gate.ts`, mutations in `evals/recipes/mutations.ts`) asks whether the gate alone, and the gate plus the model reviewer, stop bad rules and pass good ones. The gate was not changed to make any number pass.

### Method

- Good set: every rule of the reference recipes committed in `fixtures/`: `adapters` (19 TypeScript rules: hono, tanstack, drizzle) and `go-recipes/chi`, `nethttp`, `gin`, `sql` (18 Go rules). 37 rules. The recipes of `docs/recipes/` belong to pinned clones that are not in the checkout, so they are not run here (unmeasured). `linking`, `pnpm-turbo` and `linking-repos/*` repeat subsets of `adapters` and are left out.
- Known overlap: the 10 template rules (#81) equal rules in `docs/recipes/react-tanstarter` and `golang-gin-realworld-example-app`, which were derived from the same fixtures. The numbers below are therefore not independent of those two recipes.
- Bad set: 141 mutations of the 37 rules, each a pure function of one rule, applied only where they apply: pattern widened to any call (`$FN($$$ARGS)`), `constraints` dropped, `read` and `write` swapped, the `path` or `table` capture pointed at another capture of the rule, `files` widened to `**/*`, `when.dependency` removed, rule moved to a fixture that does not use the stack (`go-basic` for TypeScript rules, `single-pkg` for Go rules).
- Each rule is gated inside its whole recipe, for that rule only, with `runGate` (`minMatches: 2`). The default origin is `template` (1 match example and 1 noMatch example are enough, as in the reference recipes); `--origin human` also exempts `min_matches`.
- Bar (proposal D7): at least 90% of bad rules stopped, at least 90% of good rules passed, no approved bad rule that takes the precision of its repo under 95%.

### Gate alone (origin `template`)

| Set               | Stopped or passed | Gates that stopped them                                    |
| ----------------- | ----------------- | ---------------------------------------------------------- |
| good rules passed | 56.75% (21/37)    |                                                            |
| bad rules stopped | 83.68% (118/141)  |                                                            |
| widen-pattern     | 100.00% (37/37)   | engine 17, examples 36, min_matches 17, schema 1, yield 14 |
| drop-constraints  | 88.23% (15/17)    | examples 11, min_matches 6, yield 3                        |
| swap-read-write   | 71.42% (5/7)      | min_matches 3, yield 2                                     |
| wrong-capture     | 100.00% (12/12)   | min_matches 5, unreadable 6, yield 7                       |
| widen-files       | 0.00% (0/1)       |                                                            |
| drop-dependency   | 40.00% (12/30)    | min_matches 12, yield 1                                    |
| move-repo         | 100.00% (37/37)   | min_matches 37                                             |

Same run with `--origin human` (`min_matches` exempt): good rules passed 94.59% (35/37), bad rules stopped 44.68% (63/141).

### Verdict (gate alone)

Does not meet the D7 bar on the template run: 56.75% of good rules passed (bar 90%) and 83.68% of bad rules stopped (bar 90%). Reading the misses:

- Good rules failing: 14 of 16 fail only `min_matches`, because the fixtures are small and a variant (`hono-route-on`, `drizzle-join`, `chi-handle`, ...) has fewer than 2 sites in them. That is a fixture size limit, not a rule fault: with `min_matches` exempt, 94.59% pass. The other 2 (`go-recipes/sql` `orm-write` and `orm-read`) fail `yield`.
- Bad rules passing: 12 of 23 are `drop-dependency` rules that match the same sites with or without the condition, because the fixture does use the stack. The gate cannot see the difference in that repo, and the rule is only wrong in a repo without the stack, which `move-repo` covers (100%). Without `drop-dependency`, the gate stops 95.5% (106/111) of bad rules. The other passing mutations are 2 `drop-constraints`, 2 `swap-read-write` and the single `widen-files` rule: a gate blind spot, since nothing in it checks that the node kind (read or write) or the file set is right. Those are the cases the reviewer is for.
- `widen-files` has 1 applicable rule only, so its share is not meaningful.
- Precision clause (no approved bad rule under 95% precision on its repo): not measured; it needs hand labels and the reviewer.

### Gate plus reviewer

Not measured (needs a model run by hand: `codeplumb recipe work --headless`, 3 runs). The executor of this issue does not run the real `claude` binary or any model. To measure by hand: `pnpm eval:recipe-gate --emit-reviewer-set <file>` writes the rules that passed the gate (good and bad, with fixture and mutation); submit and review them with the headless worker (at most 60 reviewer items, 400,000 tokens and 90 minutes in all, 2 attempts; timeouts and worker errors are data), write per run `[{ "key", "state", "tokens" }]`, then `pnpm eval:recipe-gate --reviewer-results <file>` prints the gate-plus-reviewer table per mutation kind with the tokens.

### Review constants

`REVIEW_MAX_WRONG = 0`, `REVIEW_MAX_UNSURE = 1`, `REVIEW_MAX_MISSED = 1` (`packages/core/src/recipe/review-gate.ts`) are unchanged and not yet fitted: the fit needs the reviewer numbers above. Fit them on the fixtures and tuning repos only, record the fit here, freeze them, then run the held-out repos once. Never tune on held-out labels.

## Generation

Issue #105. `pnpm eval:recipe-gen` (`scripts/eval-recipe-gen.ts`) asks whether recipes generated at init reach the hand-written ones on the six labeled held-out public repos (`formbricks`, `react-tanstarter`, `golang-gin-realworld-example-app`, `node-express-realworld-example-app` with the M9 caveat: labels written by the recipe author; `lms-server` and `blog-api` from R19, blind). Nothing was tuned on held-out labels; a miss is recorded as it came out. Clones were made with `pnpm eval:clone` into a scratch directory and copied per run; indexing used precise mode off and no recipe.

Bar: recall 90%, precision 95%, probe recall 90%. Probe recall is the share of labeled sites in a file that holds a probe site (the labels carry files, not lines).

### Template-only (no model)

Templates exist for hono, tanstack, drizzle, chi and gin only. Template proposals in `react-tanstarter` and `golang-gin-realworld-example-app` share fixtures with the reference recipes of those repos (leakage): they are shown, and left out of the totals. Outputs of those two are in `evals/recipes/generated/`.

| Repo                                      | Kind               | Labels  | Template-only recall | Template-only precision | Probe recall                    |
| ----------------------------------------- | ------------------ | ------- | -------------------- | ----------------------- | ------------------------------- |
| formbricks                                | endpoint           | 52      | 0% (0/52)            | n/a (0 predicted)       | 100% (52/52)                    |
| formbricks                                | table              | 79      | 0% (0/79)            | n/a                     | 0% (0/79)                       |
| formbricks                                | read               | 145     | 0% (0/145)           | n/a                     | 90.3% (131/145)                 |
| formbricks                                | write              | 55      | 0% (0/55)            | n/a                     | 80.0% (44/55)                   |
| node-express-realworld-example-app        | endpoint           | 20      | 0%                   | n/a                     | 100% (20/20)                    |
| node-express-realworld-example-app        | table              | 4       | 0%                   | n/a                     | 100% (4/4)                      |
| node-express-realworld-example-app        | read               | 5       | 0%                   | n/a                     | 100% (5/5)                      |
| node-express-realworld-example-app        | write              | 4       | 0%                   | n/a                     | 100% (4/4)                      |
| lms-server                                | endpoint           | 16      | 0%                   | n/a                     | 100% (16/16)                    |
| lms-server                                | table              | 9       | 0%                   | n/a                     | 100% (9/9)                      |
| lms-server                                | read               | 10      | 0%                   | n/a                     | 100% (10/10)                    |
| lms-server                                | write              | 9       | 0%                   | n/a                     | 100% (9/9)                      |
| blog-api                                  | endpoint           | 16      | 0%                   | n/a                     | 0% (0/16), no probe site at all |
| blog-api                                  | table              | 3       | 0%                   | n/a                     | 0% (0/3)                        |
| blog-api                                  | read               | 5       | 0%                   | n/a                     | 0% (0/5)                        |
| blog-api                                  | write              | 3       | 0%                   | n/a                     | 0% (0/3)                        |
| golang-gin-realworld-example-app (leaked) | endpoint           | 20      | 100% (20/20)         | 100% (20/20)            | 100% (27/27)                    |
| golang-gin-realworld-example-app (leaked) | table, read, write | 7, 9, 6 | 0%                   | n/a                     | 0%                              |
| react-tanstarter (leaked)                 | table              | 4       | 100% (4/4)           | 100% (4/4)              | 0% (0/4)                        |
| react-tanstarter (leaked)                 | endpoint           | 2       | 0%                   | n/a                     | 0% (0/2)                        |

Totals without the two leaked repos: template-only recall 0% on every kind (no template applies to those four stacks), no predictions so precision is n/a. Probe recall over all six repos: endpoint 86.5% (115/133), table 12.3% (13/106), read 83.9% (146/174), write 74.0% (57/77). Verdict: template-only does not reach the Bar on stacks without a template, and the probes meet the 90% bar only for endpoints on four repos, reads on three, writes on two (formbricks writes are at 80%); table probes (schema files) miss almost everywhere.

### Full lifecycle (headless author and reviewer)

Run with the real `claude` binary through `--run-lifecycle` on `lms-server`, `node-express-realworld-example-app` and `blog-api`, one run each (item cap 20, token cap 250,000 per repo), not retried.

| Repo                               | Approved rules | Work items | Model calls | Tokens  | Recall, precision (all kinds) | Gaps (`cannot_express`)                |
| ---------------------------------- | -------------- | ---------- | ----------- | ------- | ----------------------------- | -------------------------------------- |
| lms-server                         | 0              | 7          | 19          | 96,904  | 0%, n/a                       | 1 (shape 37683fc3..., #177)            |
| node-express-realworld-example-app | 0              | 8          | 22          | 114,294 | 0%, n/a                       | 1 (shape 7d822128..., #178)            |
| blog-api                           | 0              | 0          | 0           | 0       | 0%, n/a                       | none (no candidates: zero probe sites) |

Attempts per approved rule: n/a (no rule was approved). Run-to-run agreement: not measured (one run per repo; 3 runs were not started). `formbricks`, `golang-gin-realworld-example-app` and `react-tanstarter`: full lifecycle not measured (needs a model run by hand; the permission to start those model runs was denied in this session). Totals of the model runs: 15 work items and 211,198 tokens of the caps of 150 and 1,500,000.

Verdict: the Bar (90% recall, 95% precision) is not met by the generated recipes on the repos measured; the lifecycle produced no approved rule on any of them.

## Lifecycle trace on tuning repos

Measured 2026-12-09 with `pnpm eval:recipe-gen --role tuning --only <repo> --run-lifecycle 1 --item-cap 20 --token-cap 250000 --trace <file>`: one run per repo, headless worker (`claude -p`), no tuning. The worker model is the config alias `sonnet` (effort `medium`) for both `recipe.draft` and `recipe.review`; the run does not record a concrete model id, so none is given. Neither cap was hit: both runs ended on "queue empty". Clones were pinned (`backend_bm@4b19ee1`, `water-go@bb47dcb`) and deleted after each run.

Result: no rule was approved on either repo. Recall of the lifecycle recipe is 0 on every kind (backend_bm 0/11 endpoint, 0/2 table, 0/7 read, 0/3 write; water-go 0/6, 0/3, 0/3, 0/3).

|                            | backend_bm | water-go |
| -------------------------- | ---------- | -------- |
| work items                 | 5          | 6        |
| model calls                | 13         | 23       |
| tokens (of 250,000)        | 59,650     | 92,614   |
| approved                   | 0          | 0        |
| gate_failed                | 4          | 5        |
| review_rejected            | 0          | 0        |
| cannot_express             | 1          | 1        |
| budget                     | 0          | 0        |
| error                      | 0          | 0        |
| failed gate check `schema` | 4          | 5        |
| any other gate check       | 0          | 0        |

Which stage stopped items, from the trace lines:

- Author: stopped 1 item per repo with `cannot_express` (backend_bm: a `schema-block` shape with 1 site; water-go: a `sql-text` shape with 1 site). Each took 1 attempt. The trace does not record which of skip, `cannot_express` or `not_a_pattern` it was.
- Gate: stopped 4 items on backend_bm and 5 on water-go. Every one of them failed the `schema` check, on the last of 3 attempts. That is the only gate check that failed anywhere. No item reached the `approval_gate` check.
- Reviewer: stopped 0 items on both repos. No item got a review (`review` is null on every line), so no `wrong`, `unsure` or `missed` count exists.

Reading: on these two repos the lifecycle stops at the gate's `schema` check, before review. The trace holds counts and names only, so it does not say why the `schema` check failed.

Known trace quirk: an item whose review went unanswered shows as `budget`, not `error` (#213). It does not affect these runs: both show 0 `budget`.
