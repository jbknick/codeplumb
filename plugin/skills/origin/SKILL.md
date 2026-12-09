---
name: origin
description: Find the earlier changes most likely to have introduced a bug that was just fixed, with a short explanation of each. Usage /codeplumb:origin [<pr number> | <base>...<head>] [--plain].
disable-model-invocation: true
argument-hint: [<pr number> | <base>...<head>] [--plain]
---

Find where the bug fixed by `$ARGUMENTS` may have come from. Read only: never edit, commit or post anything.

1. Read the arguments: a number is `pr`, `<base>...<head>` is `base` and `head`, nothing is the working tree. `--plain`, "no explanation" or "without a model" means no explanation.
2. Call `mcp__plugin_codeplumb_codeplumb__codeplumb_origin` with them. If it returns `{error, message}` (for example `shallow_clone`), show the message and stop. Show any `notes` lines as they are.
3. If `--plain` was given, `report_too_large_to_explain` is true, or `report.likely` and `report.possible` are both empty, print `text` and stop.
4. Start one `origin-explainer` subagent (foreground) whose prompt is the line `report_id: <report_id>` and then `<report>`, the `report` JSON and `</report>`; when `report_truncated` is true, pass the part shown. Put nothing else in the prompt: no file contents, no conversation.
5. If its whole answer begins with `NOT VALIDATED`, or it returned no answer, print the line `The explanation could not be validated. The list below is the plain result.` and then the `text` from step 2. The agent has already retried once.
6. Otherwise print its answer as it is.

Never edit, reorder or reword the report or the agent's text. Keep the heading `Likely causes (leads to check, not verdicts)`. The candidates are leads to check, not verdicts.
