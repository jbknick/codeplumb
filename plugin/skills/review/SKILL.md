---
name: review
description: Review a branch or pull request grounded in its blast radius (changed functions, callers by hop, boundary crossings, risk). Usage /codeplumb:review <base>...<head> or /codeplumb:review --pr <n>.
disable-model-invocation: true
argument-hint: <base>...<head> | --pr <n>
---

Review `$ARGUMENTS` with the Codeplumb blast radius. Read only: never edit, commit, push or post anything (no GitHub comments).

1. If `$ARGUMENTS` is empty, ask for a range (`main...HEAD`) or a pull request (`--pr 42`) and stop.
2. Run `CLAUDE_PLUGIN_DATA="${CLAUDE_PLUGIN_DATA}" "${CLAUDE_PLUGIN_ROOT}/bin/codeplumb" review $ARGUMENTS --json` in the repository root. It prints the symbol diff (`changes`, `files`, `importChanges`, `mergeBase`) and `impact` (`risk`, `callersByHop`, `crossings`, `notes`, and `consumers`: per changed symbol or file, `direct` (directly affected, with `uses`) and `potential` (potentially affected, with `via`)).
3. If it fails, show its message and stop. For `--pr`, a `gh` error means `gh` is missing or not logged in: suggest `gh auth login`, or the range form it names. If `impact` is null, say the repository has no index (`/codeplumb:init`) and review the diff without callers.
4. Review in this order, reading code with `Read`, `Grep` and `git diff <mergeBase> <head> -- <path>` only:
   - the risk level and each reason;
   - every change with `signatureChanged`: read its directly affected consumers (its `consumers` entry's `direct`, else `callersByHop[0].ids`; ids are `sym:<path>#<name>`) and check each use still fits the new signature;
   - removed, renamed or moved exports that notes say are still used;
   - crossings (a package used by an app, another workspace, client and server) and the other notes (undeclared imports, duplicated code);
   - then the rest of the diff.
5. Finish with a short list of findings, most serious first, each with `path:line`, what is wrong and why, naming who is affected (directly, and potentially through which consumer). Say plainly when nothing was found.
6. Call `mcp__plugin_codeplumb_codeplumb__codeplumb_open_view` with `view: "review"` and `filters: { range: "<base>...<head>" }` (the `base` and `head` the JSON printed) and end with the `url` it returns on its own line. Do not fetch it.
