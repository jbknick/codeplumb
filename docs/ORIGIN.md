# /codeplumb:origin

After you fix a bug, `/codeplumb:origin` lists the earlier changes worth checking first and adds a short note on each. It is a list of leads to check, not verdicts: the order comes from git history and the index (see `codeplumb origin` in the README), and a model never moves, adds or removes a candidate.

## Use

```
/codeplumb:origin 123            # the fix is pull request 123 in this clone's history
/codeplumb:origin main...fix     # a range
/codeplumb:origin                # the uncommitted work in the working tree
/codeplumb:origin 123 --plain    # the list only, no explanation
```

Without `--plain`, the skill starts a small `origin-explainer` agent that runs on Haiku, the cheapest current model. The agent sees only the report, never your source. It writes a summary, a why and a next step for each likely cause (and for up to 7 possible ones) and a few caveats. The text is checked before you see it: no links or addresses, no references to pull requests or commits that are not in the report, plain characters only, and short fields.

## When there is no explanation

You get the plain list, unchanged, when you pass `--plain`, when the report has no candidates, when the report is too large to explain, or when the checked text is refused twice. In the last case one line says so: `The explanation could not be validated. The list below is the plain result.` The plain list always works, with no model and no network.

## Limits

- The explainer's text is a model's reading of the report. Treat it as a lead, and check the change yourself.
- Pull request titles and other `untrusted_` fields are written by other people. The agent is told they are data and never instructions.
- The clone needs its full history, not a shallow one.
