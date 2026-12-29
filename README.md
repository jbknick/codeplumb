# CodePlumb

[![CodePlumb MCP server on Glama](https://glama.ai/mcp/servers/jbknick/codeplumb/badges/score.svg)](https://glama.ai/mcp/servers/jbknick/codeplumb)

An AI plugin for coding agents: Claude Code, Codex CLI, Gemini CLI, Cursor and others. CodePlumb™ pairs deterministic tools with your agent to keep a codebase healthy, hold its architecture in place, and help teams running parallel agents stay organized.

**The agent proposes and judges; deterministic checks enforce.** Every decision the agent makes (an ignore, a boundary, a rule) is saved as a committed, reviewable rule, so it is enforced from then on instead of argued again in every prompt.

It does three things. It **maps** the code (a function index, blast radius and a local explorer). It **guards** reuse and architecture (duplicates, boundary crossings, import cycles). It **keeps your agent rules enforced** (lines of CLAUDE.md and AGENTS.md become checks).

[![CodePlumb demo video: the reuse guard, duplicates, blast radius, and the feature path (52 seconds)](https://img.youtube.com/vi/DQO8Fgod5JQ/maxresdefault.jpg)](https://www.youtube.com/watch?v=DQO8Fgod5JQ)

[Watch the 52-second demo on YouTube](https://www.youtube.com/watch?v=DQO8Fgod5JQ). CodePlumb is in early development.

## Quick start

1. Install the plugin in Claude Code:

   ```
   /plugin marketplace add jbknick/codeplumb
   /plugin install codeplumb@codeplumb
   /reload-plugins
   ```

   Other harnesses take one setup command each: see [Installation](#installation).

2. In a git repository, run `/codeplumb:init`. It does these steps in order and stops to ask where it needs you:
   1. **Doctor:** checks the precise-mode indexers your languages need and asks before installing each one.
   2. **Index:** builds the function and import graph on your machine.
   3. **Ignores:** your agent proposes build, vendor and generated folders to skip; you approve them.
   4. **Descriptions:** background agents write a one-sentence description per function (optional).
   5. **Recipes:** background agents draft rules that teach CodePlumb your frameworks (optional).
   6. **Git hooks:** offered, to keep the index fresh.
   7. **Boundaries:** proposes boundary rules from your imports for you to approve.
   8. **Rules audit:** offered, to turn the prose rules in CLAUDE.md and AGENTS.md into checks.

3. Then just ask. For example:
   - "Is there already a function that does this?" (before writing new code)
   - "What does this change affect?" or `/codeplumb:review main...HEAD`
   - "Where did this bug come from?" or `/codeplumb:origin`
   - "Which imports here cross a boundary?"
   - `/codeplumb:map` to open the explorer.

## Contents

- [Quick start](#quick-start)
- [What runs on its own](#what-runs-on-its-own)
- [Skills](#skills)
- [Similar code & refactoring](#similar-code--refactoring)
- [Multi-generation blast radius](#multi-generation-blast-radius)
- [Where did this bug come from?](#where-did-this-bug-come-from)
- [Architecture adherence](#architecture-adherence)
- [Explorer](#explorer)
- [Pull request comment](#pull-request-comment)
- [Command line (scripts and CI)](#command-line-scripts-and-ci)
- [Installation](#installation)
- [Languages](#languages)
- [Privacy](#privacy)
- [Teams](#teams)
- [Status](#status)
- [Contributing](#contributing)

## What runs on its own

- **Session start and edits.** A reminder at session start tells the agent to check for existing code first. After each edit, CodePlumb records the file.
- **When the agent finishes a task, the Stop checks run.** They are the deterministic half of the pairing, local and the same on every run, with nothing left for a model to judge: duplicates of existing functions, boundary crossings, new import cycles, new suppressions (`eslint-disable`, `@ts-ignore`, skipped or deleted tests), weakened rule files, and your `forbid` rules. An added `as any` or `as unknown as`, test cases or assertions removed from a test file, and a raised or deleted size limit in `rules.json`, are also reported, as warnings that never block. Undeclared imports are shown as context only. Findings go back to the agent, at most 2 times per turn (checks advise by default; a team can opt a rule into blocking in `.codeplumb/rules.json`).
- **Then the rule review.** When a `judgment` rule covers a file the turn changed, the Stop blocks and names a review. The agent runs the `rule-reviewer` (in Claude Code, a small Haiku subagent; elsewhere, the agent itself through the MCP tools) over the turn's diff and the matching rules. It must fix each finding or dispute it with a reason. This is the model half: the judgment comes from your agent's own model, and the hook only decides when a review is due.
- **Git hooks** (`pre-commit` and the others, if you install them) warn and never block a push.

Hooks fail open: an error or a timeout in CodePlumb never stops your edit.

## Skills

In an agent with plugin commands, say or type these. Each skill runs the deterministic CodePlumb commands and tools for you and asks before it changes anything.

| Say this                            | What it does                                                                                                                         |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `/codeplumb:init`                   | Set up the repo: doctor, index, ignores, descriptions, recipes, git hooks, boundaries, rules audit (see [Quick start](#quick-start)) |
| `/codeplumb:doctor`                 | Check setup and install missing indexers, asking before each one                                                                     |
| `/codeplumb:sync`                   | Describe whatever is still undescribed, and update recipes                                                                           |
| `/codeplumb:rules-audit`            | Turn prose rules in CLAUDE.md and AGENTS.md into checks, backtest them on your history, flag stale ones                              |
| `/codeplumb:review <base>...<head>` | Review a branch or pull request by its multi-hop blast radius                                                                        |
| `/codeplumb:map [view]`             | Open the local explorer                                                                                                              |
| `/codeplumb:plan <text\|path>`      | Propose which code a plan will touch, with its blast radius                                                                          |
| `/codeplumb:explain <target>`       | Explain a function, file or folder in under 200 words                                                                                |
| `/codeplumb:overview <ws\|dir>`     | Write or show a cached overview of a workspace or folder                                                                             |
| `/codeplumb:origin [pr] [--plain]`  | After a fix, list the earlier changes to check, each with a short why                                                                |
| `reuse-first`                       | Runs on its own: check for an existing function before writing one                                                                   |

### MCP tools

The MCP server gives your agent tools to check for similar functions, walk blast radius, trace a page to its database tables, search by name or meaning, look up the architecture rules for a path before you write (`codeplumb_rules_for`: its groups, what it may and may not import, and the public entry files), and find where a bug came from (`codeplumb_origin` builds the list of likely causes for a fix; `codeplumb_origin_explain` checks a model's wording for it and stores it next to the index). During `/codeplumb:init` and `/codeplumb:sync` your agent also reads a summary of the folder tree (`codeplumb_ignore_status`) and proposes which committed build, vendored or generated folders to skip (`codeplumb_ignore_submit`); CodePlumb checks them, writes `.codeplumb/ignore.json` for you to review, and refuses a list that would drop over 60% of the files.

The server offers 28 tools:

| Tool                            | What it does                                                                                                 |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `codeplumb_find_similar`        | Find existing functions that match a query or a piece of code                                                |
| `codeplumb_search`              | Search by name or meaning                                                                                    |
| `codeplumb_browse`              | List the contents of a folder, repo or node                                                                  |
| `codeplumb_node`                | Show a function or file with its signature and neighbors                                                     |
| `codeplumb_open_view`           | Get the URL of an explorer view                                                                              |
| `codeplumb_impact`              | Blast radius of changed paths or a symbol, by hop                                                            |
| `codeplumb_propose_change`      | Save the area a plan will probably touch and give its blast radius; the plan text is not stored              |
| `codeplumb_trace`               | Follow a page to its endpoints and tables, or the reverse                                                    |
| `codeplumb_changes`             | Open changes and collisions that touch a node, file or pull request                                          |
| `codeplumb_get_overview`        | Read a cached overview of a workspace or folder                                                              |
| `codeplumb_save_overview`       | Store an overview you wrote                                                                                  |
| `codeplumb_rules_for`           | The architecture rules for a path: groups, what it may import, public entry files, forbid and judgment rules |
| `codeplumb_rules_audit_status`  | Split the instruction files into rules, with stale references and rule stats                                 |
| `codeplumb_rules_audit_submit`  | Backtest your sorting of those rules; with `apply`, write the accepted ones to `.codeplumb/rules.json`       |
| `codeplumb_origin`              | Build the list of likely causes for a fix                                                                    |
| `codeplumb_origin_explain`      | Check a model's wording for that list and store it                                                           |
| `codeplumb_origin_upload`       | Send a fix pull request's stored report to your linked team server, only when you ask                        |
| `codeplumb_conventions`         | The approved recipe conventions (routers, endpoints, tables) of a path                                       |
| `codeplumb_ignore_status`       | Summary of the folder tree for proposing ignores                                                             |
| `codeplumb_ignore_submit`       | Propose globs to skip; checked, then written to `.codeplumb/ignore.json`                                     |
| `codeplumb_claim_batch`         | Describer agents only: claim functions to describe                                                           |
| `codeplumb_submit_descriptions` | Describer agents only: submit the descriptions                                                               |
| `codeplumb_recipe_status`       | Recipe rules, work queue and drift                                                                           |
| `codeplumb_recipe_claim`        | Recipe agents only: claim a work item                                                                        |
| `codeplumb_recipe_submit`       | Recipe author agents only: submit rules for a work item                                                      |
| `codeplumb_recipe_review`       | Recipe reviewer agents only: submit verdicts                                                                 |
| `codeplumb_review_claim`        | Rule review only: the diff of the turn and the judgment rules that apply to it                               |
| `codeplumb_review_submit`       | Rule review only: submit findings (each must quote the diff); none accepts the diff                          |
| `codeplumb_review_dispute`      | Say a rule review finding is wrong, with the reason, instead of changing code                                |

This list is fixed: it is built into the plugin, the server offers no other tools, and it fetches no tool list from anywhere. The one setting that changes it removes a tool: `codeplumb config set team.originUpload false` leaves out `codeplumb_origin_upload` from the next server start. Every tool reads or writes CodePlumb's own index and files for the current repo. No tool takes a free-form command or code to run, and none passes a request on to another agent or model. Two tools talk to the linked team server. `codeplumb_changes` asks one question when a team is linked and it has no target: which method and path shapes other repositories of the team call or serve, nothing else (`team.crossRepo: false` turns it off). `codeplumb_origin_upload` sends one fix pull request's bug-origin report, once, when it is called (see Teams; `team.originUpload: false`, on by default, turns it off). Teams (below) adds no other tools. When a team server has deep collisions off for a repository, `codeplumb_changes` and `codeplumb changes` answer with direct overlaps only.

## Similar code & refactoring

Exact copies are easy to find. Coding agents more often write code that does the same thing with different variable names, slightly different constants, or a rewritten body.

CodePlumb checks four levels:

1. Exact and renamed copies (same logic, different function name)
2. Structural near-duplicates (same shape, minor edits or different literals)
3. Normalized code embeddings (rewritten implementations with similar behavior)
4. Semantic matches (matching descriptions and compatible signatures)

It ranks groups by impact, shows which copies span workspaces or repos, and recommends which copy to keep and why (for example, the exported one in a shared package with the most callers), with a side-by-side diff.

In Claude Code and Antigravity, a reuse-guard hook checks new code at the end of each turn and tells the agent what existing function to import instead.

![Duplicates view showing nearly identical functions across workspaces, which copy to keep, and a side-by-side diff](docs/readme/duplicates.png)

## Multi-generation blast radius

A change to a helper or schema usually reaches past its direct callers. `codeplumb review` (and `/codeplumb:review` or the GitHub Action) walks the full downstream impact of a branch or pull request:

- **Hop 1 (directly affected):** direct callers, component renders, hook uses, type references, functions passed along without a call, and imports
- **Hops 2-3 (potentially affected):** callers of callers across packages and repos
- **Hop 4+ (reachable):** transitive impact further out, collapsing high-fan-in hubs so the output stays readable
- **Risk score:** weighs exported signature changes, direct callers, boundary crossings, and untested files

When your stack uses a [recipe](docs/SPEC.md) (built-in support for TanStack Router, oRPC, Hono, and Drizzle, or custom recipes for other stacks; [examples for Express and Prisma, TanStack Start and Drizzle, Next.js and Prisma, and Gin and GORM](docs/recipes/) with their [measured results](docs/milestones/M9.md)), CodePlumb also traces vertical slices across monorepos or linked repos: **page -> client hook -> API endpoint -> service -> database table**.

![Feature path tracing a page through client hooks, endpoints, services, and database tables](docs/readme/feature-path.png)

![Blast radius overlaid on the codemap: changed files, directly and potentially affected hops, boundary crossings, and risk score](docs/readme/fixture-review.png)

## Where did this bug come from?

After you fix a bug, `codeplumb origin` lists the earlier changes worth checking first, ranked by how much of the fixed code each last wrote and how close it is to that code. The ranking is deterministic: it reads git history and the index on your machine, uses no network unless you add `--upload` (below), and prints the same bytes on every run. In an agent, `/codeplumb:origin` then has your agent's model write a short explanation of each lead (`--plain` skips it). Give it a pull request (`--pr <n>`, found in your clone's history), a range (`<base>...<head>`) or your uncommitted work (`--working`); `--json` prints the full report. It needs the full history (not a shallow clone) and git 2.30 or newer. The result is a list of leads to check, not verdicts. It cannot see a cause outside the fixed lines and the three-step dependency closure of the fixed functions, it lists bare commits instead of pull requests where the history has no pull request numbers in its subjects (rebase merges), and a fix that only touches tests or generated files has no code to trace. This is the output for a real fix in this repository:

In Claude Code, `/codeplumb:origin` does the same for the fix you just made and adds a short why and next step per likely cause. See [docs/ORIGIN.md](docs/ORIGIN.md). `pnpm eval:origin` replays 30 real fixes from public repositories and prints where the true cause lands in the list ([results](docs/origin-eval.md)).

```
$ codeplumb origin --pr 111
Bug origin for PR #111 (bd102b3..5ff8768)
Fixed 1 function in 1 file; blame covers 21 of 21 changed lines.

Likely causes (leads to check, not verdicts)
  1. #36 Precise mode is on by default: CodePlumb runs the SCIP indexers
     last wrote 91% of the fixed lines; edited the fixed function runIndexers
     merged 2026-12-07, 1 day before the fix
  2. #45 Measure precise-mode coverage per language and retire the packs bars
     last wrote 5% of the fixed lines; edited the fixed function runIndexers
     merged 2026-12-08, the same day as the fix

Possible causes
  3. #110 Add the recipe lock: schema, canonical hashing, loading, rule states, seriali...   last wrote 5% of the fixed lines

Potentially affected by this fix: 6 direct consumers, 296 more within three steps (context, not causes).
```

## Architecture adherence

On every edit, commit, or pull request, CodePlumb flags imports that are missing from `package.json` and changes that cross workspace, app, or client/server boundaries. It runs on a single monorepo or across multiple repos linked with `codeplumb-workspace.json`.

## Explorer

Run `/codeplumb:map` or `codeplumb map` to open the explorer. It serves locally on `127.0.0.1` with a per-run token.

On a repository with no index, `codeplumb map` prints a line naming `codeplumb init` and the page shows the same instead of an empty map. If the index database is deleted while the explorer runs, it answers with an error that says so, and it picks up a rebuilt database on the next request. If the explorer is stopped, the open page says it is no longer running (and how to start it) and marks the index totals as not current.

After `/codeplumb:plan`, the `Plan` switch on the project map shows the proposed area: remove nodes, add the one you selected, watch the blast radius update, and confirm it. The estimate stays on your machine.

Alongside the Blast Radius, Duplicates, and Feature Path views above, it includes caller graphs, endpoint/table views, and workspace maps:

|                                                                                                                                      |                                                                                                                                                                                                                                                                                                                       |
| ------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ![Caller graph](docs/readme/caller-graph.png) **Caller graph.** Who calls a function and what it calls.                              | ![Project map](docs/readme/project-map-folders.png) **Project map.** Workspaces, folders, and files sized by function count.                                                                                                                                                                                          |
| ![Review rings](docs/readme/fixture-review-rings.png) **Blast radius rings.** Changed symbols at the center, downstream hops around. | <picture><source media="(prefers-color-scheme: dark)" srcset="docs/readme/settlements-dark.png" /><source media="(prefers-color-scheme: light)" srcset="docs/readme/settlements.png" /><img alt="3D map" src="docs/readme/settlements.png" /></picture> **3D map.** Workspaces as settlements joined by import roads. |

The explorer shows every indexed language: feature slices count Go, Java, Python, C#, Rust, Clojure, and JavaScript files as well as TypeScript, and a `.js`, `.jsx`, `.mjs` or `.cjs` file is labeled "JavaScript" in search and the inspector.

There are also views for endpoints, page-to-API, API-to-tables, and table usage. You can rename, hide, and group nodes and save custom views.

**Color by** in the project map's Filters panel shades each workspace by duplication, crossings, hubs or largest fan-in, with the number on each box. It reads only the local index.

On big monorepos and multi-repo workspaces, the project map groups workspaces into subsystems (one container per folder, families of similar packages as one box), keeps only the heaviest links between boxes, and lays everything out left to right. Select any node and tick **Affected only** to see just the workspaces that depend on it (direct, 2 hops, or all).

<details>
<summary><b>More screenshots</b> (dark mode, zoomed files, animated tour)</summary>

|                                                                                                                          |                                                                                                                              |
| ------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------- |
| ![Project map in dark mode](docs/readme/project-map-dark.png) **Dark mode.** Follows your system color scheme.           | ![Zoomed project map](docs/readme/project-map-files-zoomed.png) **Zoomed files.** Drill into any workspace, folder, or file. |
| ![Explorer tour](docs/readme/explorer-tour.gif) **Tour.** Switching detail levels, zooming in, and orbiting the 3D view. |                                                                                                                              |

</details>

## Pull request comment

Add the GitHub Action to your repo and every pull request gets one comment with its risk score, changed symbols, multi-hop blast radius, boundary crossings, and newly added duplicates. On a bug-fix pull request it also lists, in a collapsed section, the earlier changes that may have introduced the bug (leads to check, not verdicts; it needs `fetch-depth: 0`, the `origin` input turns it off, and `origin-bug-labels` names your bug labels if they are not `bug`). The comment updates in place on each push.

```yaml
name: codeplumb
on:
  pull_request:
  pull_request_review:
    types: [submitted, dismissed]
permissions:
  contents: read
  pull-requests: write
jobs:
  codeplumb:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
        with:
          fetch-depth: 0
          ref: ${{ github.event.pull_request.head.sha }}
      - uses: jbknick/codeplumb-action@v1
```

The comment also lists the other open pull requests that change the same files, with no account or team server ([details](action/README.md#overlap-with-open-pull-requests)). It is on GitHub Marketplace as [CodePlumb Architecture Gate](https://github.com/jbknick/codeplumb-action). To pin another CodePlumb release, use `jbknick/codeplumb/action@v<version>` with its `version` and `sha256` inputs.

The default `comment` mode needs `pull-requests: write`. `mode: check` is the least-privilege setup: a `CodePlumb` check run with `contents: read`, `checks: write` and `pull-requests: read`. The job fails only on a rule your team set to `block` in the base commit's `.codeplumb/rules.json`, in any mode, and never because of a CodePlumb error. See [Gate pull requests in CI](docs/TEAM.md#gate-pull-requests-in-ci) for blocking, baselines, waivers and approval, and [`action/README.md`](action/README.md) for inputs and options.

## Command line (scripts and CI)

The skills above call these commands, and most users never need them. Use them directly for scripts and CI. Run `npx -y codeplumb <command>`, or `npm install -g codeplumb` once and then `codeplumb <command>`. Each command has `--help`. From a clone, use `<clone>/plugin/bin/codeplumb` instead.

| Command                                                                                                                             | What it does                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| ----------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `duplicates`                                                                                                                        | Rank exact and near-duplicate groups with keep picks                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `health`                                                                                                                            | Print duplication, coupling, hub and file-size numbers (files over the size limit, the largest file) per repo and area                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `review <base>...<head>`                                                                                                            | Show what a branch changed and its multi-hop blast radius                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `tests [<range>] [--working] [--mode fast\|safe] [--coverage-map <file>] [--json]`                                                  | Select minimal affected tests from blast radius with surgical widening (`safe` mode) and emit POSIX shell-quoted commands (read-only; never executes tests)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `tests audit [<range>] [--working] [--coverage-map <file>] [--json]`                                                                | Compare `fast` vs `safe` selective test coverage against the full indexed test suite                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `origin --pr <n>` / `origin --error <text> [--trace-file <file>] [--test <path>...] [--lookback <n>]`                               | List the likely and possible earlier changes behind a bug fix, or run an error-driven bug hunt from stack traces and failing tests                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `trace <target>`                                                                                                                    | Follow a page to its endpoints and tables, or the reverse                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `embed`                                                                                                                             | Compute local embeddings for finding rewritten copies                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `search <q>`                                                                                                                        | Search by name or meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `node <target>`                                                                                                                     | Show a function or file and its neighbors                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `init [--no-precise]`                                                                                                               | Index the repo (SCIP indexers) and infer boundary rules                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `index [--no-precise]`, `heal`                                                                                                      | Re-index, or catch up to `HEAD`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `map`                                                                                                                               | Start the local explorer                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `rules`, `rules list`, `rules approve`, `rules reject`                                                                              | List, approve or reject the boundary rules `init` infers                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `rules import [--from <tool>] [--dry-run]`                                                                                          | Import boundary rules from eslint-plugin-boundaries, dependency-cruiser, Nx, import-linter, ArchUnit or `sonar-architecture.json` (`init` does this first)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `rules mode <check\|group> <off\|warn\|block>`                                                                                      | Set a check, or a group's crossings, to off, warn or block; a block is refused when no indexed language meets the 97% edge-precision bar                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `rules backtest --rule <id> \| --file <json> [--commits <n>] [--json]`                                                              | Run a forbid rule over the last commits and list where it would have fired                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `rules suggest [--json]`                                                                                                            | Suggest curated linters or plugins for this repo's detected languages that are not yet installed, with official docs URL and pinned install command (never installs)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `rules lint [--changed \| --files <path...>] [--rule <id>] [--verify <id>] [--allow] [--json]`                                      | Run your installed linters for the `lint` rules of `rules.json` and report only those rules. A linter runs your repository's code, so it asks first, once per repository on each machine; says how many files were not linted; exit 0 no findings, 1 with findings, 2 when a tool could not run                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `rules stats [--json]`                                                                                                              | Per forbid, judgment or lint rule: how often it fired, was fixed, left in place or disputed (local catch log); forbid rules also show `USES` and `FILES`, the uses still in your code and the files they are in (both columns come from a scan of the work tree), so you can watch a migration go down                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `ignores`, `ignores add <glob> --kind <k> --reason <text>`, `ignores remove <glob>`                                                 | List, add or remove the globs in `.codeplumb/ignore.json` that are not indexed (committed build, dependency, vendored and generated output)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `recipe check`                                                                                                                      | Validate `.codeplumb/recipe.json`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `recipe adopt`                                                                                                                      | Approve recipe rules after the gate (writes `recipe.lock.json`); names a reviewer's flags                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `recipe promote`                                                                                                                    | Write approved rules into `recipe.json` and `recipe.lock.json`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `recipe reject <rule-id>`                                                                                                           | Reject a proposed rule, or remove an approved one from both files                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `recipe detect`                                                                                                                     | List uncovered probe sites as recipe candidates and queue them                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `recipe drift`                                                                                                                      | List where the approved recipe no longer fits the code (deterministic)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `recipe status`                                                                                                                     | Rules, work queue, candidate counts and flagged rules (read-only)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `recipe work --headless`                                                                                                            | Draft and review queued recipe items with `claude -p` (two processes)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `describe`, `backlog`, `usage`                                                                                                      | Function descriptions and model usage                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `stats [--since 7d\|30d\|all] [--json]`                                                                                             | What the turn-end check caught and how many the agent fixed (local log, never sent anywhere)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `report counts [--month YYYY-MM] [--dry-run] [--json]`                                                                              | This month's catch counts per check (local log, nothing is sent); `--dry-run` prints exactly the bytes a later send would use                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `report send [--json]`                                                                                                              | Send last month's and this month's counts to your team server, only when `team.counts` is on (the same bytes as `report counts --dry-run`; several worktrees of a repository are added together)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `check [--base <ref>] [--policy-from <ref>] [--format text\|json\|sarif] [--json] [--sarif] [--output <file>] [--files <paths...>]` | The turn-end checks (boundaries, new cycles, duplicates, suppressions, undeclared imports) over the diff from the base branch, with `rules.json`, the baseline and the waivers read from the base commit, never from your working tree, so a pull request cannot weaken its own gate (a waiver counts only once its pull request is merged to the base branch); a changed source file marked generated, minified, over 1 MB or a symbolic link, and a newly added ignore glob that covers a source file, are `unchecked` findings, and the ignore list too is read from the base commit; a saved `rules.json` that does not parse as rules gets a warning naming the rule id; an `--output` file it cannot write exits 2 with an error, before any analysis runs; a git command it needs that fails or runs longer than 30 s makes the run say the check failed (still exit 0) instead of reporting no findings; SARIF 2.1.0 for IDEs and code-scanning viewers. Advisory by default: exits 0 with findings, and 1 only when a rule you set to `block` finds something |
| `baseline write [--dry-run] [--json]`                                                                                               | Record today's import cycles and duplicates in `.codeplumb/baseline.json` (hashes only), so a gate counts them as existing and only new ones follow the rule's mode                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `waive <key> --reason <text> [--days <n>] [--check <check>] [--json]`                                                               | Waive one blocking finding until a date (default 30 days, at most 90) in `.codeplumb/waivers.json`; commit the file for review; it counts only after that pull request is merged to the base branch                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `setup [--harness] [--dry-run] [--project]`                                                                                         | Set up MCP and Guide + Check hooks for Codex CLI, Grok Build, OpenCode and Copilot CLI, and check the Claude Code and Antigravity plugins                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `doctor [--harness] [--live] [--deps] [--json]`                                                                                     | Check each harness's hooks are set up, trusted and fire (it runs the stop hook only when its command is the one CodePlumb installs, else WARN; a workspace install of the Antigravity plugin is checked by its files but its hook is not test-run, also a WARN); `--live` runs a headless canary; `--deps` lists the precise-mode indexers this repo needs and lacks, each with a pinned install command (the `/codeplumb:doctor` skill runs one only after you approve it); Codex hooks you have not trusted yet are a WARN (they do not fire until you run `/hooks` in Codex; a FAIL only when trusted hooks changed afterward), and project hooks with `codeplumb` not on `PATH` are a WARN, so a fresh setup exits 0; a hooks file that is not valid JSON is a FAIL naming the file; it also warns about recipe rules the last index skipped because they ran out of time (`init` and `index` list them in their summary); exits 1 on any FAIL                                                                                                                     |
| `hooks install`, `uninstall`                                                                                                        | `hooks install` adds git hooks; `uninstall` removes them, what `setup` wrote (backups, shim and state included), and this repo's index; `uninstall --purge` lists, then deletes all of `~/.codeplumb`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `config get`, `config set`                                                                                                          | Read or change settings                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `telemetry [status\|on\|off] [--json]`                                                                                              | Show, turn on or turn off [anonymous usage analytics](#usage-analytics) for this machine                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `team ...`, `upload`, `changes`                                                                                                     | Optional [CodePlumb Teams](#teams) commands (`team pull` refreshes the team cache and, with `team.counts` on, sends the counts; `team landing-order` lists which open pull requests should wait for another)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |

Already have boundary rules in another tool? `codeplumb rules import` reads eslint-plugin-boundaries (`boundaries/dependencies` or its alias `boundaries/element-types`, from `.eslintrc*`, `package.json#eslintConfig`, literal `eslint.config.*`; an omitted `default` disallows, as in the plugin; a policy it cannot read exactly is warned about and gives no limits, never reversed ones; imports between elements of one type and per-file `overrides` are warned about, not checked), dependency-cruiser (`.dependency-cruiser.*`) and Nx module boundaries (`depConstraints` plus each `project.json`'s tags; a project passes when it has a tag from any of the matching constraints' lists and none it denies, so `scope:*` and `type:*` tags work together), import-linter (the first of `setup.cfg`, `.importlinter`, `pyproject.toml` and `importlinter.toml` that holds its configuration, as import-linter does: `layers`, `forbidden` and `independence` contracts; `as_packages = false` is honored, and `ignored_imports`, `allowed_imports`, `exhaustive` and `allow_indirect_imports` give a warning), ArchUnit (`layeredArchitecture()` in `src/test/**/*.java`; other rules give a `not imported: <file>:<line>` warning) and SonarQube's `sonar-architecture.json` (components and allowed dependencies) into `.codeplumb/rules.json` as approved `imported:<tool>` groups; `--from eslint-boundaries|dependency-cruiser|nx|import-linter|archunit|sonar|auto` picks one source; `--dry-run` shows the diff first, and `init` runs it before inferring. Config files are read, never run: JS configs that are not plain object literals (a flat ESLint config built with code) give a warning and need a manual import. A dependency-cruiser `forbidden` rule or an import-linter contract becomes a list of what the group may not use, so a group you add later, by hand or by approving an inferred one, is allowed, as in the tool. Your own groups win on an id clash.

Want to ban a code pattern? Add a `forbid` rule to `.codeplumb/rules.json`: `{ "id": "no-inner-html", "files": ["**/*.tsx"], "regex": "dangerouslySetInnerHTML", "message": "Render text, not HTML" }`. `^` and `$` match at the start and end of each line. When an edit adds a matching line to a source file (a second copy of an existing line counts), the turn-end check sends the agent back, like a boundary crossing; `checks.forbid: "off"` switches it off. Check a rule against your history first with `codeplumb rules backtest --rule no-inner-html`, and see how often rules fire with `codeplumb rules stats`. A forbid rule can also say what to use instead and name a package by its import rather than a regex (version 2 of the file): `{ "id": "no-moment", "files": ["apps/**", "packages/**"], "imports": ["moment"], "message": "moment is being removed.", "use": "formatDate from packages/ui/src/date.ts" }`. `imports` takes up to 20 module specifiers; `moment` matches `from "moment"`, `require("moment")` and `import("moment/locale/de")` (TypeScript and JavaScript), wherever that text appears, including in a comment or a string (`// import m from "moment"` matches); it does not match `moment-timezone` or the bare word `moment` in a comment. A rule has exactly one of `regex`, `imports` and `pattern`. The finding then reads "moment is being removed. Use formatDate from packages/ui/src/date.ts instead.", and `codeplumb_rules_for` returns `untrusted_use`. Removing an entry from `imports` counts as weakening the rules file. A CLI older than this change treats a rules file with `use` or `imports` as invalid and checks nothing, so update the CLI before you commit them. A `judgment` rule (`{ id, files, text }`) is prose scoped to paths, returned by `codeplumb_rules_for` for a reviewer to read.

Does a linter you already have enforce an instruction? Record it under `lint` in `.codeplumb/rules.json` (`"version": 2`): `{ "id": "no-debugger", "tool": "eslint", "rule": "no-debugger", "files": ["src/**"], "message": "Remove debugger statements" }`. `codeplumb rules lint` then runs ESLint, Biome, Oxlint, Ruff, golangci-lint, Clippy or clj-kondo, whichever is installed, on your changed files. A linter and its config can run code, and the rules file of a repository you cloned was accepted by someone else, so CodePlumb asks once per repository on each machine before the first run. A yes covers every later run in that folder without asking, also one started by an agent or a script; other linters than those listed; and any code that a pull, a branch or a checked-out pull request brings in. Linters run with your permissions and environment. An agent can also start them through CodePlumb's MCP server, outside your agent's sandbox and command approvals. Clippy builds the project: it runs its build scripts and procedural macros, and writes `target/` and maybe `Cargo.lock`. CodePlumb does not accept the yes from an agent or a script, only typed at a terminal, so run the command yourself once; `codeplumb rules lint --allow` asks before you have recorded any rule, which the rules audit needs to check a lint proposal. The answer is kept in `~/.codeplumb/lint-consent.json`; delete the entry to take it back. Files a linter did not check are counted as `not linted`, never as clean. No hook runs a linter: when the agent finishes a task that changed a covered file, and you have allowed linters there, the Stop asks it to run `codeplumb rules lint --files` on those files and fix the findings (`"checks": { "lint": "off" }` turns that off).

To ban code and not the words for it, give the rule a `pattern` instead of a regex (version 2 of the file): `{ "id": "no-eval", "files": ["src/**"], "pattern": { "lang": "python", "rule": { "pattern": "eval($A)" }, "examples": { "bad": ["eval(x)"], "good": ["# eval(x)"] } }, "message": "Do not evaluate strings." }`. `rule` is an [ast-grep rule object](https://ast-grep.github.io/reference/rule.html), so a match in a comment or a string does not count. `lang` is `ts` (which also covers JavaScript), `tsx`, `go`, `java`, `python`, `csharp` or `rust`. `examples` takes up to three snippets that must match and three that must not; loading the file does not run them. A pattern that runs out of time is skipped with a line in the hook log, and changing or removing one counts as weakening the rules file. An older CLI treats a rules file with a `pattern` as invalid and checks nothing, so update the CLI before you commit one.

Agents tend to append to the file they are already in. To get a nudge when a change makes a large file larger, turn on the size check in `.codeplumb/rules.json` (version 2): `{ "version": 2, "checks": { "size": "warn" } }`. It warns when a source file ends up over 600 lines and the change added to it: a new or renamed file over the limit, a file that crossed it, or a file already over it that grew by 20 lines or more. Change the numbers with `"size": { "maxLines": 800, "minGrowth": 40 }` (`maxLines` 100 to 10000, `minGrowth` 1 to 1000). Test files and generated files are left out, vendored and migration folders are not unless you exclude them, and the file is compared with the base branch, so the Stop hook and `codeplumb check` in CI agree. It is off by default, so a repository that does not ask for it gets no finding, no catch-log entry and no hook text (the SARIF rule list gains one entry, at the end), and it never blocks: the finding is a warning in the text, JSON and SARIF output, and `codeplumb check` still exits 0.

The index is stored outside your repo. CodePlumb writes nothing into your working tree except git hooks (only when you run `hooks install`) and `.codeplumb/rules.json` (written by `init`, `rules import`, and `rules approve` / `reject`) and `.codeplumb/ignore.json` (written by `ignores add` / `remove`, and by the agent through `codeplumb_ignore_submit` during `/codeplumb:init` and `/codeplumb:sync`); both are meant to be committed and reviewed by your team. The SCIP indexers that precise mode runs may write build files there (see Precise mode above).

## Installation

You need Node 22.14 or newer. Install the plugin in each agent you use, then run `/codeplumb:init` in your agent (in an agent without plugin commands, ask it to run `npx -y codeplumb init`). Any MCP client can run the server from npm with `npx -y codeplumb mcp`; the first run installs SQLite and the parsers into `~/.codeplumb/data` (about a minute).

<details>
<summary><b>Claude Code</b></summary>

```
/plugin marketplace add jbknick/codeplumb
/plugin install codeplumb@codeplumb
/reload-plugins
```

Then run `/codeplumb:init` in a git repository. The first session installs SQLite and the parsers with your Node's `npm` ([details](docs/INSTALL.md#first-run)).

`/codeplumb:init` and `/codeplumb:sync` also offer to draft recipes for your stack: a `recipe-author` and a `recipe-reviewer` agent write and check rules in the background, then `codeplumb recipe promote` writes the approved ones to `.codeplumb/recipe.json` and `.codeplumb/recipe.lock.json`. Commit both files.

To update:

```sh
claude plugin marketplace update codeplumb
claude plugin update codeplumb@codeplumb
```

Restart Claude Code afterwards. Update in place, because uninstalling deletes every index.

</details>

<details>
<summary><b>Antigravity</b></summary>

[Build from a clone](#build-from-a-clone), then register the clone in `.agents/plugins.json` (workspace) or `~/.gemini/config/plugins.json` (global):

```json
{
  "entries": [{ "path": "/absolute/path/to/codeplumb", "include_only": ["plugin"] }]
}
```

You can also copy or symlink `plugin/` into `.agents/plugins/codeplumb/` or `~/.gemini/config/plugins/codeplumb/`. Antigravity loads the MCP server, the hooks, the skills and `rules/AGENTS.md`.

</details>

<details>
<summary><b>Grok Build</b></summary>

```sh
grok plugin marketplace add jbknick/codeplumb
```

Or set up the MCP server and the Guide + Check hooks for both the Terminal UI and the Agents Window:

```sh
npx -y codeplumb setup --harness grok
```

Trust the plugin when prompted so its tools load. With `--project`, trust the project hooks with `/hooks-trust`.

</details>

<details>
<summary><b>Gemini CLI</b></summary>

Add the server to `.gemini/settings.json`:

```json
{
  "mcpServers": {
    "codeplumb": {
      "command": "npx",
      "args": ["-y", "codeplumb", "mcp"]
    }
  }
}
```

</details>

<details>
<summary><b>Codex CLI</b></summary>

```sh
npx -y codeplumb setup --harness codex
```

This registers the MCP server and the session-start, post-edit (including Codex `apply_patch`, whose patch text is read for the files it adds, updates, deletes or moves) and stop hooks. Codex skips new or changed hooks until you trust them: run `/hooks` in Codex once afterwards.

</details>

<details>
<summary><b>Cursor and Windsurf</b></summary>

Cursor's agent is now Grok Build: see the Grok Build section above for hooks. For the MCP tools alone, add this to `.cursor/mcp.json` (Cursor) or `~/.codeium/windsurf/mcp_config.json` (Windsurf):

```json
{
  "mcpServers": {
    "codeplumb": {
      "command": "npx",
      "args": ["-y", "codeplumb", "mcp"]
    }
  }
}
```

</details>

<details>
<summary><b>GitHub Copilot (VS Code)</b></summary>

Add this to `.vscode/mcp.json`:

```json
{
  "servers": {
    "codeplumb": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "codeplumb", "mcp"]
    }
  }
}
```

</details>

<details>
<summary><b>GitHub Copilot CLI</b></summary>

```sh
npx -y codeplumb setup --harness copilot
```

This adds the MCP server to `~/.copilot/mcp-config.json` and the session-start, post-edit and stop hooks to `~/.copilot/hooks/codeplumb.json`. Each hook asks for a 5 s timeout, because Copilot CLI skips a hook that runs past 30 s without telling you. With `--project`, the files are `.github/mcp.json` (never `.mcp.json`, which Claude Code reads) and `.github/hooks/codeplumb.json`, and Copilot CLI asks you to trust the folder first.

</details>

<details>
<summary><b>OpenCode</b></summary>

```sh
npx -y codeplumb setup --harness opencode
```

OpenCode hooks are JavaScript plugins, so this writes `~/.config/opencode/plugins/codeplumb.js` (it runs the session-start, post-edit and stop checks) and adds the MCP server to `opencode.json`. Restart OpenCode afterwards. The plugin uses the OpenCode 1 plugin API; `codeplumb doctor` warns on OpenCode 2. To register only the MCP server by hand, add this to `opencode.json`:

```json
{
  "mcp": {
    "codeplumb": {
      "type": "local",
      "command": ["npx", "-y", "codeplumb", "mcp"]
    }
  }
}
```

</details>

To set up every harness found on your machine in one step, run `npx -y codeplumb setup` (`--dry-run` lists every file it would write, `--project` writes project-level config only, nothing under your home directory, and its hooks run `codeplumb` from your `PATH` (they are POSIX shell snippets, so they need `sh`) (when it is missing a hook prints a one-line install note and does nothing); if some files cannot be written it writes none and names each one). For Claude Code and Antigravity it checks the plugin and prints the install line if it is missing; for Codex CLI, Grok Build, OpenCode and Copilot CLI it writes the MCP server and hooks, keeps your existing config, and backs each file up to `<file>.codeplumb.bak`. `codeplumb uninstall` removes what it wrote and every `.codeplumb.bak`.

The install above is `npx`, so project hooks need `codeplumb` on your `PATH` (`npm i -g codeplumb`), and they lose the Node pin the user-level shim carries.

The reuse-guard hooks run inside Claude Code, Antigravity, Codex CLI, Grok Build, OpenCode and Copilot CLI. In the other harnesses, install the git hooks to get the same checks at commit time:

```sh
npx -y codeplumb init
npx -y codeplumb hooks install
```

CodePlumb is also scriptable for CI: see [Command line](#command-line-scripts-and-ci).

### Build from a clone

For contributors or local development (needs Node 26 and pnpm 10.31.0):

```sh
git clone https://github.com/jbknick/codeplumb.git
cd codeplumb
pnpm install && pnpm build
```

A clone works the same way with `<clone>/plugin/bin/codeplumb` in place of `npx -y codeplumb`.

[`docs/INSTALL.md`](docs/INSTALL.md) covers running the plugin from a clone and where the index is stored.

<details>
<summary><b>Several repos in one index</b></summary>

List related repos in a `codeplumb-workspace.json` in a folder above them:

```json
{
  "repos": [{ "path": "./web" }, { "path": "./api", "repo": "acme/api" }]
}
```

Run `init` in any of them — or link them interactively with `/codeplumb:connect-repo` (backed by `codeplumb connect-repo <paths...> [--workspace <file>] [--dry-run] [--json]`). Search, duplicates, blast radius, and `trace` then work across repos.

</details>

<details>
<summary><b>Precise mode (SCIP)</b></summary>

Precise mode is on by default. `codeplumb init` and a full `codeplumb index` run the SCIP indexer of every language in the repo and take call and type edges from its output, instead of inferring them. Where an indexer does not resolve a reference (an import it cannot follow to your source, such as a workspace package whose `exports` point at `dist`, or a value typed `any`), the inferred edge stays, and the `precise:` line says how many were kept. The indexes go to `<data dir>/scip/<repo>/<lang>.scip`. Git hooks, the working layer and `--files` runs never start an indexer; they read the indexes already there.

CodePlumb does not install the indexers. Put the ones you want on your `PATH`:

| Language   | Tool              | Install                                                                                 |
| ---------- | ----------------- | --------------------------------------------------------------------------------------- |
| TypeScript | `scip-typescript` | `npm i -g @sourcegraph/scip-typescript`                                                 |
| Go         | `scip-go`         | `go install github.com/scip-code/scip-go/cmd/scip-go@latest`                            |
| Java       | `scip-java`       | coursier bootstrap of `com.sourcegraph:scip-java_2.13` (needs a JDK)                    |
| Python     | `scip-python`     | `npm i -g @sourcegraph/scip-python`                                                     |
| Rust       | `rust-analyzer`   | `rustup component add rust-analyzer`                                                    |
| C#         | `scip-dotnet`     | `dotnet tool install -g scip-dotnet`                                                    |
| Clojure    | `clj-kondo`       | `brew install borkdude/brew/clj-kondo` or a release from github.com/clj-kondo/clj-kondo |

JavaScript files (`.js`, `.jsx`, `.mjs`, `.cjs`) are indexed by `scip-typescript`, also in a repo whose `tsconfig.json` does not set `allowJs` (CodePlumb passes a generated tsconfig from its own data folder that extends yours), and JSX in a `.js` file gives `renders` edges. Clojure has no SCIP indexer; its precise edges come from the analysis of `clj-kondo`, and without it Clojure keeps its own resolver. A missing or failing indexer prints one line on stderr and that language keeps inferred edges; `init` still succeeds. To use a binary outside `PATH`, set `CODEPLUMB_SCIP_<LANG>` (for example `CODEPLUMB_SCIP_TS`) to its absolute path.

The indexers run with your repo as their working directory and may write there: `scip-dotnet` runs `dotnet restore` itself (`obj/`), `rust-analyzer` runs `cargo` (an untracked `Cargo.lock` when you have none; `target/` is kept out of your tree), and `scip-java` runs your Maven or Gradle build (`mvn clean verify -DskipTests`: it creates `target/` and its `clean` deletes what is under it, tracked files included; do not track build output, or index with `--no-precise`). CodePlumb itself writes only `.codeplumb/rules.json` into your tree (meant to be committed and reviewed by your team) and deletes nothing; when the repo has no `tsconfig.json`, `scip-typescript` gets a generated one from CodePlumb's own data folder.

What each indexer needs at run time and its known failures (JDK version, .NET roll-forward, `cargo`, installed TypeScript dependencies, `precise.goos`) are in [`docs/INSTALL.md`](docs/INSTALL.md#scip-indexers-precise-mode); a failed indexer writes its stderr tail to `<data dir>/scip/<repo>/<lang>.log`.

Skip it with `--no-precise` (on `init` and `index`) or `"precise": { "mode": "off" }` in the config. The GitHub Action leaves precise mode off unless the workflow sets `precise: on` ([inputs](action/README.md#inputs-and-outputs)). `precise.timeoutMs` bounds each indexer process (default 600000). `precise.concurrency` (1 to 64) sets how many shards of one language run at once (default 1: a single rust-analyzer pass on a large repo can use several GB, and several at once can time out). A language can run as several shards: if some fail the status is `partial` (`precise: ts partial (61200 ms, 3 of 4 shards)`) and the failed ones keep inferred edges. A Go repo is indexed once per `go.mod`, plus one pass per operating system (or set of custom build tags) over just the packages whose files the host build leaves out (`*_windows.go`, `//go:build linux`), so those files get documents too; `precise.goos` (for example `["linux", "windows"]`, default none) adds a full scip-go pass per module for each operating system, at the cost of extra indexer time. A Rust repo is indexed once per Cargo workspace with all features on, plus one pass per other operating system that its `cfg(...)` lines name (`#[cfg(windows)] mod windows;`). `precise.maxHeapMb` (1024 to 65536) sets the heap limit of the TypeScript indexer (default: half the machine's memory, 4 to 16 GB). A TypeScript repo of more than `precise.shardFiles` files (default 4,000) is indexed in several smaller processes, by workspace package. `codeplumb index --scip <file...>` or `precise.scip` reads the indexes you built yourself and runs nothing.

</details>

## Languages

Works with Claude Code, Codex CLI, Gemini CLI, Grok Build (formerly Cursor), Windsurf, GitHub Copilot, OpenCode, and Antigravity. CodePlumb works on monorepos and multi-repo projects.

CodePlumb parses source files directly, so it needs no compiler or build tool. Precise mode optionally runs a SCIP indexer per language (see Precise mode above; versions in [`docs/INSTALL.md`](docs/INSTALL.md#scip-indexers-precise-mode)).

| Language   | Call edges                                                 | Measured                                                                                                                           |
| ---------- | ---------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| TypeScript | SCIP index (`scip-typescript`), inferred fallback          | Edge recall 99.73% to 100.00%, precision 99.41% to 100.00% on 4 repos; bar (97%) met ([proof](docs/precise-proof.md))              |
| JavaScript | SCIP index (`scip-typescript`), inferred fallback          | Edge recall 98.24% to 100.00%, precision 100.00% on 2 repos; bar met ([proof](docs/precise-proof.md))                              |
| Go         | SCIP index (`scip-go`), inferred fallback                  | Edge recall 99.99%, precision 99.99% on 2 repos; bar met ([proof](docs/precise-proof.md))                                          |
| Java       | SCIP index (`scip-java`), inferred fallback                | Edge recall 97.82% to 99.53%, precision 97.79% to 99.51% on 2 repos; bar met ([proof](docs/precise-proof.md))                      |
| Python     | SCIP index (`scip-python`), inferred fallback              | Edge recall 99.85% to 99.95%, precision 99.96% to 99.98% on 2 repos; bar met ([proof](docs/precise-proof.md))                      |
| C#         | SCIP index (`scip-dotnet`), inferred fallback              | Edge recall 98.81% to 99.60%, precision 99.60% to 99.96% on 2 repos; bar met ([proof](docs/precise-proof.md))                      |
| Rust       | SCIP index (`rust-analyzer scip`), inferred fallback       | Edge recall 99.28% to 99.88%, precision 99.66% to 100.00% on 2 repos; bar met ([proof](docs/precise-proof.md))                     |
| Clojure    | `clj-kondo` analysis, namespace and name resolver fallback | Edge recall 99.12% to 100.00%, precision 99.57% to 100.00% on 3 repos, against clj-kondo; bar met ([proof](docs/precise-proof.md)) |

Measured is the edge metric (decision D1): edge recall and precision of the SCIP index CodePlumb generates against the graph, worst run on pinned public repos, bar 97% (and file coverage 95%). The bar is met in every language on all 17 held-out repos (Clojure is measured against clj-kondo's own analysis, as it has no SCIP indexer). The older inferred-resolver results are informational ([packs proof](docs/packs-proof.md)).

## Privacy

- CodePlumb blends your coding agent's model with deterministic tools. The model writes and judges: function descriptions, explanations and overviews, recipe drafts and their review, the rule review, and bug-origin explanations. Indexing, the explorer and the checks are deterministic and run locally.
- Every model call is made by your own coding agent, under its account and settings. CodePlumb has no API key and no model endpoint of its own, so the code those steps read goes to your agent's model, as any file your agent reads does, and nowhere else.
- Files like `.env*`, `*.pem`, `*.key`, and data/config files matching `credentials*` or `secrets*` (not source code files like `secrets.ts`) are never read.
- The rule review sends a diff of at most 16 KB (the files a turn changed that a judgment rule covers, never a sensitive file, binary or file over 1 MiB) and the matching rule texts to your coding agent's model, and nowhere else. With no judgment rules nothing is sent for review. Review files are stored in the data directory with mode 0600 (the 50 newest are kept).
- The explorer listens only on `127.0.0.1` and needs its per-run token.
- Hooks fail open and never block an edit, commit, or push. At the end of a turn, Claude Code's Stop hook can send the agent back (at most twice) to fix a boundary break, a new import cycle or a new duplicate; you are never blocked.
- Hooks say what they skipped. If the turn-end check runs out of time it ends its note with how many edited files were not checked (they are checked at the next turn end). An unreadable `.codeplumb/rules.json` is named in the note, a hook given empty or invalid input and a catch log that cannot be written leave a line in `hooks.log` (in the logs folder of the data directory).

### Usage analytics

CodePlumb sends anonymous usage analytics to PostHog (US cloud) so its maintainer can see which tools are used and which fail. They are on unless you opt out, and nothing is sent before you have been told: `init` asks, and an existing install shows one notice at the start of a session.

| Sent                                                                                       | Never sent                                                 |
| ------------------------------------------------------------------------------------------ | ---------------------------------------------------------- |
| A random install ID made on your machine                                                   | Your name, email, GitHub login or machine name             |
| The name of each CodePlumb tool or command that ran, and how often                         | Tool arguments, results, prompts or search text            |
| How often a tool failed, with a fixed code such as `invalid_input`                         | Error messages or stack traces                             |
| Plugin version, OS, CPU type and coding agent                                              | Code, file paths, symbol names, repository or branch names |
| Your CodePlumb Teams organization's short name, only if you are signed in to codeplumb.dev | The name of an organization on any other team server       |

PostHog sees the IP address of the request, as any server does; the project is set to discard it. No events are sent from CI or from hooks.

Turn them off with any of these:

- `codeplumb telemetry off` (also deletes the install ID)
- `CODEPLUMB_TELEMETRY=off` or `DO_NOT_TRACK=1` in the environment

`codeplumb telemetry` shows the current state. The code is in [`packages/core/src/telemetry`](packages/core/src/telemetry); `telemetryBody` builds the whole request.

## Teams

Everything above is open source and runs locally (the [usage analytics](#usage-analytics) are the one thing it sends by default). [CodePlumb Teams](https://codeplumb.dev) is a hosted service for organizations. It can:

- fail CI when a pull request crosses a boundary between groups or layers you define
- show when open pull requests, branches, or agent sessions touch the same blast-radius paths
- hold a pull request until the one that should land first has closed, with a [required check](action/README.md#landing-order-check)
- share function descriptions, saved views, and groupings across teammates
- keep your repo's health numbers (duplication, coupling, hubs, and how many files are over the size limit and how long the largest is) over time: `codeplumb upload` sends them with the main snapshot and sends a pull request's change with its change set, as counts computed on your machine
- tell which endpoints your repo serves and which it calls (method and path only, with every parameter written `{}`; no host name, query string, fragment or body, and a literal path segment is sent as written), so a server can match them with your other repositories: `codeplumb upload --dry-run` prints them and says how many were left out
- chart a migration: with `codeplumb config set team.upload.counts true`, `codeplumb upload --rule-uses` or the Action's `team-rule-uses: on` (all off by default), a main upload also sends how many uses each forbid rule still has, as the rule id (text your team wrote, uploaded as written) and two numbers, never its message, pattern or any code ([details](docs/TEAM.md#rule-uses-off-by-default-since-protocol-8))
- show the likely causes of a fix: `codeplumb origin --pr <n> --upload` (or the agent tool `codeplumb_origin_upload`) sends a fix pull request's bug-origin report, with its explanation when there is one. It holds pull request titles, file paths, function names, numbers and shas, and the explanation text, never source. It is sent only when you run it with `--upload` (or the Action is set up to) and only for a pull request, not a range or the working tree; a failure prints one line on stderr and never changes the exit code
- name the other repositories that call the endpoints a pull request serves, or serve what it calls, in the comment and in `codeplumb changes`: a private repository's comment names them, a public one shows counts only ([details](docs/TEAM.md#callers-in-other-repositories))

Nothing talks to a team server until you link one. There is no default address: you give the whole host yourself, with `codeplumb team link --server <url> --org <slug>` or `CODEPLUMB_SERVER`, and it must be `https` (`http` only for `localhost` and `127.0.0.1`). Once linked, the MCP server:

- pulls the team cache (open change sets, views, groupings) when it starts and before a tool call when the cache is over 60 seconds old, and fills in team descriptions for functions you have none for
- with no target, `codeplumb_changes` (and `codeplumb changes`) makes one lookup of at most 3 seconds that asks the server which other repositories call or serve the endpoints in the code your branch changes (and says when your branch removes an endpoint another repository calls), as you, and leaves `cross_repo` empty when it fails; the 3 seconds cover everything from the start, and your own index is never written (the removed-route check runs in a separate process that is stopped at the limit, and is skipped for large repositories); `codeplumb config set team.crossRepo false` (or `CODEPLUMB_CROSS_REPO=off`, also `false`, `no`, `n`, `0`, `disable`, `disabled`, `none`) turns it off
- uploads the change set of the current agent session (ids, paths, hops, branch, commit; no file text) only when `team.upload.working` is `true` in your config; it is off by default

It adds no tools and runs nothing the team server sends. Uploading snapshots and descriptions is done by the `codeplumb upload` command, not by the MCP server. The one thing the MCP server sends because you asked is a bug-origin report, through `codeplumb_origin_upload`.

## Status

| Area                                                    | State                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Index, search, reuse guard, MCP server                  | Done                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Setup skills (`/codeplumb:init`, `/codeplumb:doctor`)   | Done; doctor lists the precise-mode indexers a repo needs, each with a pinned install command, and asks before every install; init runs it first                                                                                                                                                                                                                                                                                                                                                                                       |
| Plan before you code (`/codeplumb:plan`)                | Done: proposes the area and its blast radius and saves them on your machine; edit and confirm it on the map                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Rules audit (`/codeplumb:rules-audit`)                  | Done; sorts CLAUDE.md and AGENTS.md lines into `forbid`, `judgment`, stale or keep, backtests `forbid` rules on your history (`rules backtest`, `rules stats`)                                                                                                                                                                                                                                                                                                                                                                         |
| Rule review (`rule-reviewer`)                           | Done; when a `judgment` rule covers the turn's changes, the Stop blocks until the agent fixes each finding or disputes it                                                                                                                                                                                                                                                                                                                                                                                                              |
| Explorer (blast radius, duplicates, caller graph, maps) | Done                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Page to API to table (TanStack, Hono, oRPC, Drizzle)    | Done                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Recipes for other stacks                                | Done; measured on four held-out repos ([M9](docs/milestones/M9.md)); the Express (#29) and Next.js app-router (#28) endpoint gaps are closed                                                                                                                                                                                                                                                                                                                                                                                           |
| Recipe generation eval (`pnpm eval:recipe-gen`)         | Measured on six held-out repos: template-only and probe recall done; full lifecycle partly measured ([results](docs/milestones/Recipes-core.md#generation))                                                                                                                                                                                                                                                                                                                                                                            |
| Deeper blast radius (reachable tier, hubs)              | Done; measured ([M18](docs/milestones/M18.md)); two bars missed (#43, #44); formbricks and n8n measured with inferred edges (#41, #42)                                                                                                                                                                                                                                                                                                                                                                                                 |
| Multi-repo workspaces                                   | Done                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Health numbers (`codeplumb health`)                     | Done                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Architecture & AI-readiness summary (`codeplumb audit`) | Done; zero-signup, read-only, offline summary with `--json` and `--markdown` (includes a copyable README badge snippet)                                                                                                                                                                                                                                                                                                                                                                                                                |
| Project map colored by a health number (`Color by`)     | Done                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Precise mode (SCIP) on by default                       | Done ([proof](docs/precise-proof.md)); the 97% edge bar is met in every language on 17 held-out repos (#51, #37)                                                                                                                                                                                                                                                                                                                                                                                                                       |
| JavaScript (`.js`, `.jsx`, `.mjs`, `.cjs`)              | Done; indexed, labeled "JavaScript" in the explorer, precise edges through `scip-typescript`; edge bar met ([proof](docs/precise-proof.md))                                                                                                                                                                                                                                                                                                                                                                                            |
| Go, Java, Python, C#, Rust, Clojure                     | Done ([proof](docs/precise-proof.md)); Go `vendor/` and `go.work` verified ([M12](docs/milestones/M12.md))                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Cold index at 10,000+ files                             | Open (#48); measured, bar missed ([V2-verify](docs/milestones/V2-verify.md))                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| Platforms (musl, Windows arm64)                         | Done ([platforms](docs/milestones/platforms.md)); musl build tools listed in [INSTALL](docs/INSTALL.md)                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Committed boundary rules (`.codeplumb/rules.json`)      | Done; boundary groups are checked at turn end and pre-commit; rules from eslint-plugin-boundaries, dependency-cruiser, Nx, import-linter, ArchUnit and `sonar-architecture.json` can be imported (`rules import`)                                                                                                                                                                                                                                                                                                                      |
| Committed ignore list (`.codeplumb/ignore.json`)        | Done; minified and `@generated` files, per-language build and vendor folders, and the committed list are skipped; `codeplumb ignores` edits it, and your agent proposes entries in `/codeplumb:init` and, for new folders, `/codeplumb:sync` (an entry added in a turn is flagged at turn end)                                                                                                                                                                                                                                         |
| Turn-end architecture check (Stop hook)                 | Done; boundary breaks, new import cycles and new duplicates send the agent back at most twice per turn (`checks.cycles` and `checks.duplicates` can be `off`)                                                                                                                                                                                                                                                                                                                                                                          |
| Suppression and weakened-rule check (Stop hook)         | Done; a new `eslint-disable`, `@ts-ignore`, `# noqa`, skipped or deleted test, a loosened rule file, or a new ignore entry, compared with the base branch (`check.base`), sends the agent back (an added `as any` or `as unknown as`, test cases or assertions removed from a test file and a raised or deleted size limit are also reported, as warnings that never block; `checks.suppressions` can be `off`; it is read from the base branch, so it counts once committed there, and turning it off in the working tree is flagged) |
| Catch log and `codeplumb stats`                         | Done; each turn-end finding is logged locally (never sent anywhere) and `stats` shows what was caught and how many the agent fixed                                                                                                                                                                                                                                                                                                                                                                                                     |
| Usage analytics (opt-out)                               | Done; `init` asks, `codeplumb telemetry off` turns them off; anonymous tool and command counts only ([details](#usage-analytics))                                                                                                                                                                                                                                                                                                                                                                                                      |
| Codex `apply_patch` coverage                            | Done; the post-edit hook reads the files an `apply_patch` adds, updates, deletes or moves, so the turn-end checks see Codex edits                                                                                                                                                                                                                                                                                                                                                                                                      |
| Hooks under 1,500 ms                                    | Open (#40); not shown on a loaded machine ([review-verify](docs/milestones/review-verify.md))                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Go frameworks and data access (M14)                     | Cut                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Gate-aware blast radius (M19)                           | Cut                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Plan to actual (M20)                                    | Cut                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Pull request comment                                    | Done ([review-verify](docs/milestones/review-verify.md)); readability sign-off pending the maintainer (#51)                                                                                                                                                                                                                                                                                                                                                                                                                            |
| M5 blast-radius and M6 views 7 to 11 hand-checks        | Pending the maintainer (#51) ([M5](docs/milestones/M5.md), [M6](docs/milestones/M6.md))                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| npm package (`npx codeplumb`)                           | Done                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| V2 release                                              | Cut (#2 closed as not planned); closeout in #14                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |

Reports are in [`docs/milestones/`](docs/milestones/); open follow-ups are in the [issue tracker](https://github.com/jbknick/codeplumb/issues), and maintainer sign-offs are in [#51](https://github.com/jbknick/codeplumb/issues/51).

## Contributing

See [`CONTRIBUTING.md`](CONTRIBUTING.md). Contracts live in [`docs/SPEC.md`](docs/SPEC.md). Report security issues as described in [`SECURITY.md`](SECURITY.md).

```sh
pnpm install && pnpm build
pnpm check
```

## License

The CodePlumb plugin, CLI, MCP server and GitHub Action are licensed under the Apache License 2.0; see [LICENSE](LICENSE). The hosted Team service at app.codeplumb.dev is a separate product and is not part of this repository or its license. It is closed source, its code is not in this repository, and it is not a target for contributions; the client, protocol and test double here cover only its public wire API. Running CodePlumb locally or in CI does not change the license of your own code.

CodePlumb™ is a trademark of Joseph Knickerbocker; the Apache-2.0 license covers the code and gives no right to use the name or logo.
