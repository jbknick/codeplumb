# /codeplumb:origin

After you fix a bug, `/codeplumb:origin` lists the earlier changes worth checking first and adds a short note on each. It is a list of leads to check, not verdicts: the order comes from git history and the index (see `codeplumb origin` in the README), and a model never moves, adds or removes a candidate.

## Use

```
/codeplumb:origin 123            # the fix is pull request 123 in this clone's history
/codeplumb:origin main...fix     # a range
/codeplumb:origin                # the uncommitted work in the working tree
/codeplumb:origin 123 --plain    # the list only, no explanation
```

## How the explanation is made

Without `--plain`, the skill builds the report with `codeplumb_origin` and starts a small `origin-explainer` agent that runs on a small, fast model (Haiku). The agent has no tools and sees only the report, never your source. It answers with one JSON object: a summary, a why and a next step for each likely cause (and for up to 7 possible ones), and a few caveats.

The skill, not the agent, submits that text to `codeplumb_origin_explain`, which checks it: no links or addresses, no references to pull requests or commits that are not in the report, plain characters only, short fields, and the candidates exactly as listed. You see only the text that tool returns. If it refuses the text, the agent gets the reasons and tries once more.

## When there is no explanation

You get the plain list, unchanged, when you pass `--plain`, when the report has no candidates, when the report is too large to explain, or when the text is refused twice or is not JSON. In the last case one line says so: `The explanation could not be validated. The list below is the plain result.` The plain list always works, with no model and no network.

## Sharing the report with your team

With a linked team server, `codeplumb origin --pr <n> --upload` prints the report as always and then sends it; the agent tool `codeplumb_origin_upload` sends a report that `codeplumb_origin` stored (with its explanation, when `codeplumb_origin_explain` stored one). Only a pull request's report is sent, never a range or the working tree. The report holds pull request titles, file paths, function names, numbers and shas, and the explanation text: no source. A server that does not know the route gets no upload and you see one line saying so; any failure prints one line on stderr and never changes the exit code. Run it only when you want your team to see the report.

## What it cannot see

- A cause outside the fixed lines and the three-step dependency closure of the fixed functions.
- Pull requests where the history has no pull request numbers in its subjects (rebase merges): it lists bare commits.
- A fix that only touches tests or generated files has no code to trace.
- The clone needs its full history (not a shallow one) and git 2.30 or newer.

The explainer's text is a model's reading of the report: treat it as a lead and check the change yourself. Pull request titles and other `untrusted_` fields are written by other people; the agent is told they are data, never instructions.

The ranking is pinned on recorded signals for 30 real fixes, and an end-to-end eval replays those fixes on their repositories: [origin-eval.md](origin-eval.md) says how many have been run and what it found.
