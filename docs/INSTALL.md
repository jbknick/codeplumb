# Installing and developing the plugin

Users install the plugin from the public marketplace (`/plugin marketplace add jbknick/codeplumb`, then `/plugin install codeplumb@codeplumb`; see the README's Quick start). The marketplace file at `.claude-plugin/marketplace.json` points at the plugin zip of a release, pinned by its SHA-256 (`pnpm release:marketplace`, see `CONTRIBUTING.md`). This page covers running the plugin from a clone while you work on it, and where its data lives. The plugin lives in `plugin/`. You need Node 26, pnpm 10.31.0 and Claude Code.

## Install

```sh
git clone https://github.com/jbknick/codeplumb.git
cd codeplumb
pnpm install && pnpm build
```

`pnpm build` writes `plugin/dist/` (the CLI, the MCP server and the explorer) and `plugin/deps/` (the lockfiles of the native dependencies). The plugin does not work without them. Then, in a Claude Code session:

```sh
claude --plugin-dir /absolute/path/to/codeplumb/plugin
```

`--plugin-dir` loads `plugin/` in place for that session, so a rebuild (`pnpm build`) shows after `/reload-plugins`. A run from the clone uses the workspace `node_modules`; it installs nothing.

The plugin adds the `codeplumb` MCP server, the `describer` agent and the read-only `explainer` agent and six skills that only you can start: `/codeplumb:init`, `/codeplumb:sync`, `/codeplumb:explain`, `/codeplumb:overview`, `/codeplumb:map` and `/codeplumb:review`. You can check the files without a session: `claude plugin validate plugin` and `claude plugin validate .claude-plugin/marketplace.json`.

### Installing in Antigravity

`plugin/` also ships native Antigravity plugin files (`plugin.json`, `mcp_config.json`, `hooks.json`, and `rules/AGENTS.md`). After running `pnpm install && pnpm build`, register the clone root in your workspace (`.agents/plugins.json`) or globally (`~/.gemini/config/plugins.json`); Antigravity scans each `entries[].path` one level deep for plugin directories, so `include_only` selects `plugin/`:

```json
{
  "entries": [{ "path": "/absolute/path/to/codeplumb", "include_only": ["plugin"] }]
}
```

Or copy/symlink `plugin/` into `.agents/plugins/codeplumb/` (workspace) or `~/.gemini/config/plugins/codeplumb/` (global). Antigravity automatically loads the `codeplumb` MCP server, the reuse-guard hooks (`SessionStart`, `PostToolUse` on `write_file|edit_file`, `Stop`), the `rules/AGENTS.md` guidance, and `skills/`. Antigravity sets `PLUGIN_ROOT` and `PLUGIN_DATA`; the MCP server starts from `PLUGIN_ROOT`, and the CLI, MCP server and hooks keep their data under `PLUGIN_DATA`, as they do under `CLAUDE_PLUGIN_DATA` in Claude Code. At the end of a turn with findings, the `Stop` hook asks the agent to take one more step with the note as its reason (Claude Code adds the note as context instead).

### Installing in Grok Build (`grok-cli`)

Grok Build supports Claude-Code-compatible marketplaces and standalone MCP servers:

```sh
# Via marketplace (from GitHub or a local clone):
grok plugin marketplace add jbknick/codeplumb
# Or register the built stdio MCP server directly:
grok mcp add codeplumb -- node /absolute/path/to/codeplumb/plugin/dist/mcp.js
```

Or add to `config.toml`:

```toml
[[mcpServers]]
name = "codeplumb"
command = "node"
args = ["/absolute/path/to/codeplumb/plugin/dist/mcp.js"]
```

Trust the plugin or MCP server when prompted so its tools activate.

### Installing in OpenAI Codex CLI

Register the stdio MCP server (after `pnpm install && pnpm build`):

```sh
codex mcp add codeplumb -- node /absolute/path/to/codeplumb/plugin/dist/mcp.js
```

Or add to `~/.codex/config.toml` (or `.codex/config.toml`):

```toml
[mcp_servers.codeplumb]
command = "node"
args = ["/absolute/path/to/codeplumb/plugin/dist/mcp.js"]
```

For the git-hook reuse checks, run `/absolute/path/to/codeplumb/plugin/bin/codeplumb init` and then `/absolute/path/to/codeplumb/plugin/bin/codeplumb hooks install` in your repository.

### Installing in Gemini CLI

`plugin/gemini-extension.json` packages the MCP server (`${extensionPath}/dist/mcp.js`) and `rules/AGENTS.md` as a native Gemini CLI extension. You can also configure the stdio MCP server directly in `.gemini/settings.json` (or `~/.gemini/settings.json`):

```json
{
  "mcpServers": {
    "codeplumb": {
      "command": "node",
      "args": ["/absolute/path/to/codeplumb/plugin/dist/mcp.js"]
    }
  }
}
```

### Installing in Cursor, Windsurf, VS Code (Copilot), and OpenCode

Each of these starts the built stdio server, `node /absolute/path/to/codeplumb/plugin/dist/mcp.js`. Cursor (`.cursor/mcp.json` or `~/.cursor/mcp.json`) and Windsurf (`~/.codeium/windsurf/mcp_config.json`) use the `mcpServers` shape:

```json
{
  "mcpServers": {
    "codeplumb": {
      "command": "node",
      "args": ["/absolute/path/to/codeplumb/plugin/dist/mcp.js"]
    }
  }
}
```

VS Code with GitHub Copilot reads `servers` from `.vscode/mcp.json`:

```json
{
  "servers": {
    "codeplumb": {
      "type": "stdio",
      "command": "node",
      "args": ["/absolute/path/to/codeplumb/plugin/dist/mcp.js"]
    }
  }
}
```

OpenCode takes a local server under `mcp` in `opencode.json`, with the command and its arguments in one array:

```json
{
  "mcp": {
    "codeplumb": {
      "type": "local",
      "command": ["node", "/absolute/path/to/codeplumb/plugin/dist/mcp.js"]
    }
  }
}
```

For standalone MCP harnesses, the CLI and MCP server both store data under `~/.codeplumb/data` by default (set `CODEPLUMB_DATA_DIR` to override). Run `<clone>/plugin/bin/codeplumb init` and `<clone>/plugin/bin/codeplumb hooks install` in your repository to enable git-hook duplicate, undeclared-import, and boundary checks.

### First run

Claude Code copies `plugin/` into its plugin cache without `node_modules`, so the installed plugin installs its native dependencies (SQLite, the parsers) itself, once, with the `npm` that comes with your Node. It needs Node 26: any other version stops `bin/codeplumb` with one line saying so (the hooks then do nothing). The first session prints `CodePlumb: installing dependencies (first run)` and installs in the background; the hooks stay quiet until it is done, and the MCP server waits for it (up to 120 s). A first `bin/codeplumb` command from a terminal installs them before it runs and says so on stderr. They go under `deps/` in the plugin data directory and survive plugin updates; a new release with other versions installs a fresh copy and removes the old one. The embedding runtime is installed the same way, the first time something is embedded (`codeplumb embed`, or `embed: true`). If an install fails, the error names its log, `logs/deps.log` in the plugin data directory, and the next command tries again. A run from your clone (`--plugin-dir`, or `<clone>/plugin/bin/codeplumb`) uses the clone's `node_modules` and installs nothing.

## Using the protocol package

Every release also carries `codeplumb-protocol-<version>.tgz`, the `@codeplumb/protocol` package (the wire schemas, route table, limits and a test double), with its checksum in `codeplumb-protocol-<version>.tgz.sha256` (one line, `<sha256>  codeplumb-protocol-<version>.tgz`). Any consumer that must speak the wire format without installing the CLI pins it by URL and checksum: put `"@codeplumb/protocol": "https://github.com/jbknick/codeplumb/releases/download/v<version>/codeplumb-protocol-<version>.tgz"` in its `package.json` dependencies, and check the downloaded file against the checksum the `.sha256` file holds (`sha256sum -c codeplumb-protocol-<version>.tgz.sha256`). The package exports `.` and `./testing`, and its only dependency is `zod`, at an exact version. It is not published to a package registry.

## Where the data lives

The MCP server, the hooks and the skills all use one data directory per repo: the plugin data dir Claude Code gives the plugin (`~/.claude/plugins/data/codeplumb-codeplumb/` for the `codeplumb` marketplace), under `repos/<hash>/` (repos that a `codeplumb-workspace.json` lists share one, under `workspaces/<hash>/`). Commands that Claude runs through the Bash tool do not receive `CLAUDE_PLUGIN_DATA`, so the skills pass it in explicitly and `bin/codeplumb` derives it from its own install path when it is missing. Running `bin/codeplumb` from a terminal at the installed path (`~/.claude/plugins/cache/codeplumb/codeplumb/<version>/bin/codeplumb`) gives the same directory. Running it from your clone (`<clone>/plugin/bin/codeplumb`) does not, so for terminal checks set `CLAUDE_PLUGIN_DATA` to the `data:` directory that `/codeplumb:init` printed first.

`codeplumb init` prints the data dir it used (`data:`), and `codeplumb backlog` prints it too (`Data:`, or `data_dir` with `--json`), so you can check that the CLI and the MCP server read the same store. A describer that finds no index in its data dir reports `NOT INDEXED` with that dir instead of an empty backlog.

The index lives only in that directory. With a plugin data dir in effect, nothing under `~/.codeplumb/data` is read or written, even if an index exists there; when the plugin data dir has no index for the repo, `codeplumb init` builds a fresh one and prints `codeplumb: no index for this repository in <dir>; building a fresh one`. Only a terminal run from a clone, which has no plugin data dir, uses `~/.codeplumb/data`. Commands that only read (`backlog`, `usage`, `heal`), the session-start hook and the git hooks never create a data dir for a repo without an index.

Uninstalling the plugin deletes its data directory, and the indexes with it. Update in place instead (see README, "Updating the plugin").

### After an upgrade

When an update changes the index store (its schema, or what indexing writes for unchanged files), the first non-hook command after the update deletes the old index and builds it again from scratch, and says why in one line (`codeplumb: the index was built by an older version of CodePlumb (schema 6, now 7); rebuilding it`). Non-hook means `codeplumb init`, `index`, `heal`, `map`, `search`, `node`, `trace`, `review`, the MCP server's first tool call and the explorer; hooks leave a stale index alone and exit quietly, and the session-start hook then reminds you to run `/codeplumb:init`. Descriptions and embeddings are not kept, so run `/codeplumb:sync` afterwards to describe the functions again.

To start over with a fresh index instead, delete `~/.codeplumb/data/repos/<hash>/` (or run `codeplumb uninstall` in the repo) and re-run `/codeplumb:init`.

## Use

- `/codeplumb:init` in a TypeScript git repo: indexes it, shows the estimate (functions to describe, tokens, batches), asks whether to describe everything, exported functions only, or later, then starts 4 background `describer` agents. You can keep working. It offers to install the git hooks.
- `/codeplumb:sync`: shows the backlog (`codeplumb backlog --json`) and starts describers for what is left. Run it again after an interruption: a claim that was not submitted expires after 10 minutes and returns to the queue.
- Large backlogs: a describer's run ends after 15 claims (about 150 functions), with a `MORE WORK` report, well before the subagent's `maxTurns` of 60. While work is left, `/codeplumb:init` and `/codeplumb:sync` start a fresh describer with the same worker id; they do not resume the old one, which would carry its whole history. The server hands the new run any batch the old one left unsubmitted. No env vars, worker ids or size overrides are needed.
- `/codeplumb:explain <target>`: a function, `path:line`, file, workspace or folder explained in at most 200 words with `path:line` references. Reads only.
- `/codeplumb:overview <workspace|dir>`: the cached overview if code inside has not changed, else the `explainer` writes and saves one. Overviews are never written unless you ask. They show in the explorer inspector for workspaces and folders.
- `/codeplumb:map [view] [focus]`: opens the explorer and prints its URL.
- `/codeplumb:review <base>...<head>` or `/codeplumb:review --pr <n>`: reviews a branch or pull request from its blast radius (`codeplumb review --json`): risk first, then changed signatures with their direct callers, crossings and notes, and ends with a short list of findings and a link to the review view. Reads only; it never posts to GitHub. `--pr` needs a logged-in `gh`.
- `"<plugin>/bin/codeplumb" backlog [--json]` shows pending, claimed and failed counts, the split by priority (0 exported and entry files, 1 other exported, 2 local) and the data dir. `backlog --failed [--json]` lists each failed function with the rule name of its last rejection (for example `identifier` or `shape`; the description text is never shown), and `backlog --retry-failed` puts them back to pending for the next `/codeplumb:sync`.

## Operator check (an interactive session is required)

This is the acceptance check for the plugin. It makes real model calls (Haiku) on a copy of a fixture. Use only `fixtures/`, never a private repo.

1. Copy the fixture to a scratch git repo outside this clone:

   ```sh
   FX=$(mktemp -d)/pnpm-turbo && cp -R fixtures/pnpm-turbo "$FX" && cd "$FX" \
     && git init -q && git add -A && git -c user.email=t@t -c user.name=t commit -qm init
   ```
2. Start Claude Code in `$FX` (`cd "$FX" && claude`). Start it as `claude --plugin-dir <clone path>/plugin`. Check `/plugin` shows `codeplumb` enabled with no errors and `/mcp` shows `plugin:codeplumb:codeplumb` connected.
3. In a second terminal, set `export CLAUDE_PLUGIN_DATA=<dir>`, the plugin data dir Claude Code made for this session (the newest `codeplumb-*` folder in `ls -t ~/.claude/plugins/data`; `/codeplumb:init` prints the same path as `data:`) and `G=<clone path>/plugin/bin/codeplumb`, and run `cd "$FX" && "$G" init --estimate` once, so you know the total. Run `"$G" backlog --json` and note `total` (call it N) then note the time right before you start step 4 (`date +%s`, call it T0).
4. In the session run `/codeplumb:init`. Expect the estimate, then the question. Answer "everything". Expect 4 background `describer` agents.
5. Watch progress: `watch -n 10 "cd $FX && $G backlog --json"`. `byStatus.pending` falls in steps of 10 per agent and reaches 0; `claimed` returns to 0 once every agent finishes. `failed` should stay 0 or small; `"$G" backlog --failed` names the rule each one failed. `data_dir` must match the `data:` line of `/codeplumb:init`. On a backlog above about 600 functions, expect describers to report `MORE WORK` and the session to start fresh ones with the same ids until the backlog is done.
6. When `pending` and `claimed` are both 0, note the time (T1). Functions per minute = `N_done / ((T1 - T0) / 60)`, where `N_done = N - failed`. Also run `"$G" usage` and `"$G" search <word>`, and confirm `git -C "$FX" status --porcelain` is empty (nothing is written into the repo).
7. Check the tool limit: in the session, ask `/agents` (or the transcript of a describer) and confirm it only called `codeplumb_claim_batch` and `codeplumb_submit_descriptions`.
8. Record N, T1 - T0, functions per minute and the `failed` count in the PR.

### Hooks check (PostToolUse, Stop and SessionStart)

No model calls and no description run are needed for this one. Do it in the same scratch repo `$FX` with the plugin installed (the index must exist: run `"$G" init` first).

1. Run `claude plugin validate plugin`; it must pass and list the hooks. In the session, `/hooks` shows `SessionStart`, `PostToolUse` and `Stop` entries from the `codeplumb` plugin.
2. Start a new session in `$FX`. If you ran `"$G" init`, no line appears (or `CodePlumb: N functions await descriptions ...` when the backlog is at or above the threshold). In a repo that has no index, the line is `CodePlumb: run /codeplumb:init to index this repo`.
3. Ask Claude: "Create `apps/web/src/lib/new.ts` with a `slugify(input: string): string` function that lowercases, trims, turns whitespace into dashes, strips anything outside a-z, 0-9 and dash, collapses repeated dashes and trims leading and trailing dashes." At the end of that turn (the `Stop` hook; the edit itself prints nothing), Claude should say it saw a CodePlumb note and switch to `import { slugify } from './slug'` (or tell you it exists). The note itself is in the transcript (`ctrl+o`) as `CodePlumb: slugify (apps/web/src/lib/new.ts:1) looks like slugify in apps/web/src/lib/slug.ts:1 [exact 1.00]. Import it: ...` (the tier may be `near` if Claude words the function differently).
4. Ask Claude to add `import { db } from "@acme/db"` to a file in `apps/web/src`. Expect `CodePlumb: Declare "@acme/db" in apps/web/package.json (line N)`.
5. Ask for an unrelated edit (a new constant). Expect no CodePlumb text at all.
6. `git -C "$FX" status --porcelain` shows only the files Claude wrote, nothing from CodePlumb. Run `git add -A && git commit -m t` after `"$G" hooks install`: the same findings appear on stderr in the Bash output and the commit succeeds.
7. Ask Claude, in one request, to add `import { db } from "@acme/db"` to a file in `apps/web/src` and to add `"@acme/db": "workspace:*"` to `apps/web/package.json`. Expect no CodePlumb text: the check runs once the turn's edits are done.
8. Time one hook run by hand (without a session id the edit is settled at once): `time (echo '{"tool_name":"Write","tool_input":{"file_path":"'"$FX"'/apps/web/src/lib/new.ts"},"cwd":"'"$FX"'"}' | "$G" hook post-tool-use)`; record it in the PR.

### Explainer check (`/codeplumb:explain`, `/codeplumb:overview`, `/codeplumb:map`)

Interactive session required: it makes real model calls (Sonnet). Use the scratch repo `$FX` of the first check, with the plugin installed and the index built (`"$G" init`). Descriptions are not needed; run `/codeplumb:init` first if you want the explainer to see them.

1. In the session in `$FX` run `/codeplumb:explain formatRelativeDate`. Expect an answer of at most 200 words that names `packages/utils/src/date.ts:1` (where it is defined), its callers or the fact that nothing calls it, and `path:line` references for every claim. In the transcript (`ctrl+o`) the `explainer` subagent used only `codeplumb_*`, `Read`, `Grep` or `Glob` calls. Record the answer in the issue.
2. Run `/codeplumb:overview @acme/utils`. Expect an overview of at most 1,200 characters, then `"$G" usage` shows a row with task `overview` and source `explainer`. Run it again: it returns the same text at once with no subagent and no new usage row.
3. Edit a function in `packages/utils/src/date.ts` (add a statement) and run `/codeplumb:overview @acme/utils` again: a new overview is written.
4. Run `/codeplumb:map project-map ws:@acme/utils`. Expect a `http://127.0.0.1:<port>/...` link; open it. Select the `@acme/utils` workspace: the inspector shows "Overview — generated, may be wrong" with the text from step 3. Select `@acme/web`: it shows "Run /codeplumb:overview ws:@acme/web in Claude Code".
5. `git -C "$FX" status --porcelain` is empty (nothing was written into the repo) and `/agents` shows `explainer` with no `Write`, `Edit` or `Bash` tool.

Clean up with `"$G" uninstall` in `$FX`.
