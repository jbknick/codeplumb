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
