# CodePlumb

CodePlumb indexes your repository into a graph of workspaces, files, functions and the calls between them. Your coding agent uses it to find code that already exists before writing a new copy, and you can browse it in a local web app.

It works with Claude Code, Antigravity, Grok Build, Gemini CLI, Codex CLI, Cursor, Windsurf, GitHub Copilot and OpenCode. It reads TypeScript, Go, Java, Python, C#, Rust and Clojure.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/readme/project-map-dark.png" />
  <source media="(prefers-color-scheme: light)" srcset="docs/readme/project-map-workspaces.png" />
  <img alt="The project map: boxes are workspaces, arrows are imports between them" src="docs/readme/project-map-workspaces.png" />
</picture>

CodePlumb is in early development.

## Contents

- [What it does](#what-it-does)
- [Installation](#installation)
- [Skills](#skills)
- [Explorer](#explorer)
- [Command line](#command-line)
- [Languages](#languages)
- [Pull request comment](#pull-request-comment)
- [Teams](#teams)
- [Privacy](#privacy)
- [Status](#status)
- [Contributing](#contributing)

## What it does

- When the agent finishes a turn, CodePlumb checks the new code. If a function copies one that already exists, or an import isn't declared in `package.json`, the agent gets a short note saying what to import instead.
- The agent can search the code by name or by what it does, and look up callers, callees and the blast radius of a change.
- A local browser app shows a project map, caller graphs, duplicated code, and a review of any branch or pull request.
- A GitHub Action posts each pull request's blast radius and the duplicates it adds.

Everything is local unless you join a team; see [`docs/TEAM.md`](docs/TEAM.md) for exactly what is uploaded. Indexing makes no model calls and needs no API key.

## Installation

You need Node 26. Install CodePlumb once for each harness you use.

<details>
<summary><b>Claude Code</b></summary>

```
/plugin marketplace add jbknick/codeplumb
/plugin install codeplumb@codeplumb
/reload-plugins
```

Then run `/codeplumb:init` in a git repository. The first session installs SQLite and the parsers with your Node's `npm` ([details](docs/INSTALL.md#first-run)).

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

Or [build from a clone](#build-from-a-clone) and add only the MCP server:

```sh
grok mcp add codeplumb -- node /absolute/path/to/codeplumb/plugin/dist/mcp.js
```

Trust the plugin when prompted so its tools load.

</details>

<details>
<summary><b>Gemini CLI</b></summary>

[Build from a clone](#build-from-a-clone). `plugin/gemini-extension.json` packages the MCP server and `rules/AGENTS.md` as an extension. Or add the server to `.gemini/settings.json`:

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

</details>

<details>
<summary><b>Codex CLI</b></summary>

[Build from a clone](#build-from-a-clone), then:

```sh
codex mcp add codeplumb -- node /absolute/path/to/codeplumb/plugin/dist/mcp.js
```

</details>

<details>
<summary><b>Cursor and Windsurf</b></summary>

[Build from a clone](#build-from-a-clone), then add this to `.cursor/mcp.json` (Cursor) or `~/.codeium/windsurf/mcp_config.json` (Windsurf):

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

</details>

<details>
<summary><b>GitHub Copilot (VS Code)</b></summary>

[Build from a clone](#build-from-a-clone), then add this to `.vscode/mcp.json`:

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

</details>

<details>
<summary><b>OpenCode</b></summary>

[Build from a clone](#build-from-a-clone), then add this to `opencode.json`:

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

</details>

### Build from a clone

Needs Node 26 and pnpm 10.31.0.

```sh
git clone https://github.com/jbknick/codeplumb.git
cd codeplumb
pnpm install && pnpm build
```

The reuse-guard hooks run inside Claude Code and Antigravity. In the other harnesses, install the git hooks to get the same checks at commit time:

```sh
<clone>/plugin/bin/codeplumb init
<clone>/plugin/bin/codeplumb hooks install
```

[`docs/INSTALL.md`](docs/INSTALL.md) covers running the plugin from a clone and where the index is stored.

## Skills

| Skill                               | What it does                                                        |
| ----------------------------------- | ------------------------------------------------------------------- |
| `/codeplumb:init`                   | Index the repo and start background agents that describe functions  |
| `/codeplumb:sync`                   | Describe whatever is still undescribed                              |
| `/codeplumb:explain <target>`       | Explain a function, file or folder in under 200 words               |
| `/codeplumb:overview <ws\|dir>`     | Write or show a cached overview of a workspace or folder            |
| `/codeplumb:map [view]`             | Open the explorer                                                   |
| `/codeplumb:review <base>...<head>` | Review a branch or pull request by its blast radius                 |
| `reuse-first`                       | Runs on its own: checks for an existing function before writing one |

The MCP server gives the agent tools to search, browse, trace a page to its database tables, and check the impact of a change.

## Explorer

Run `/codeplumb:map`, or `codeplumb map` in a terminal. It serves on `127.0.0.1` with a per-run token.

|                                                                                                                                      |                                                                                                                                                                                                                                                                                                                       |
| ------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ![Project map](docs/readme/project-map-folders.png) **Project map.** Workspaces, folders and files sized by function count.          | ![Caller graph](docs/readme/caller-graph.png) **Caller graph.** Who calls a function and what it calls.                                                                                                                                                                                                               |
| ![Duplicates](docs/readme/duplicates.png) **Duplicates.** Copied functions, biggest first, with the copy to keep.                    | ![Review](docs/readme/fixture-review.png) **Review.** What a branch changed and what uses it.                                                                                                                                                                                                                         |
| ![Feature path](docs/readme/feature-path.png) **Feature path.** Trace a page through its client hooks, endpoints, services and data. | <picture><source media="(prefers-color-scheme: dark)" srcset="docs/readme/settlements-dark.png" /><source media="(prefers-color-scheme: light)" srcset="docs/readme/settlements.png" /><img alt="3D map" src="docs/readme/settlements.png" /></picture> **3D map.** Workspaces as settlements joined by import roads. |

There are also views for endpoints, page-to-API, API-to-tables and table usage (TanStack Router, oRPC, Hono, Drizzle, or any stack described by a [recipe](docs/SPEC.md)), plus a team layer. You can rename, hide and group nodes and save views.

<details>
<summary><b>More screenshots</b> (dark mode, zoomed files, team layer, animated tour)</summary>

|                                                                                                                       |                                                                                                                               |
| --------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| ![Project map in dark mode](docs/readme/project-map-dark.png) **Dark mode.** Follows your system color scheme.        | ![Zoomed project map](docs/readme/project-map-files-zoomed.png) **Zoomed files.** Drill into any workspace, folder or file.   |
| ![Team layer](docs/readme/team-layer.png) **Team layer.** Open pull requests, branches, sessions and collision paths. | ![Explorer tour](docs/readme/explorer-tour.gif) **Tour.** Switching detail levels, zooming in and orbiting the 3D settlement. |

</details>

## Command line

From a clone, run `node <clone>/plugin/dist/cli.js <command>`. Each command has `--help`.

| Command                        | What it does                                              |
| ------------------------------ | --------------------------------------------------------- |
| `init`                         | Index the repo                                            |
| `index`, `heal`                | Re-index, or catch up to `HEAD`                           |
| `embed`                        | Compute local embeddings for finding rewritten copies     |
| `search <q>`                   | Search by name or meaning                                 |
| `node <target>`                | Show a function or file and its neighbors                 |
| `trace <target>`               | Follow a page to its endpoints and tables, or the reverse |
| `review <base>...<head>`       | Show what a branch changed and its blast radius           |
| `duplicates`                   | List duplicated code                                      |
| `map`                          | Start the explorer                                        |
| `recipe check`                 | Validate `.codeplumb/recipe.json`                         |
| `describe`, `backlog`, `usage` | Function descriptions and model usage                     |
| `hooks install`, `uninstall`   | Add or remove git hooks; remove the index                 |
| `upload`                       | Send the main graph or a change set to a team server      |
| `team login`, `link`, `status` | Sign in to a team server, link a checkout, check the link |
| `changes`                      | List open team changes that touch code (needs a team)     |
| `config get`, `config set`     | Read or change settings                                   |

The index is stored outside your repo. CodePlumb writes nothing into your working tree except git hooks, and only when you run `hooks install`.

<details>
<summary><b>Several repos in one index</b></summary>

List related repos in a `codeplumb-workspace.json` in a folder above them:

```json
{
  "repos": [{ "path": "./web" }, { "path": "./api", "repo": "acme/api" }]
}
```

Run `init` in any of them. Search, duplicates and `trace` then work across repos.

</details>

<details>
<summary><b>Precise mode (SCIP)</b></summary>

`codeplumb index --scip <file>` takes call and type edges from a SCIP index you built with your own indexer, instead of inferring them. Off by default.

</details>

## Languages

Files are read from their syntax, so no compiler or build tool is needed.

| Language   | Call edges                     | Measured                                                            |
| ---------- | ------------------------------ | ------------------------------------------------------------------- |
| TypeScript | Own indexer                    | Imports and parsing                                                 |
| Go         | Declared types                 | Not yet for the current resolver                                    |
| Java       | Declared types                 | Recall below bar on one of two repos ([proof](docs/packs-proof.md)) |
| Python     | Declared types and assignments | Precision met, recall below bar ([proof](docs/packs-proof.md))      |
| C#, Rust   | Declared types                 | Not measured                                                        |
| Clojure    | Namespaces and names           | Against clj-kondo ([proof](docs/packs-proof.md#clojure))            |

## Pull request comment

Add the GitHub Action to your repo and every pull request gets one comment with its risk, the code it changes, what uses that code, and the duplicates it adds. The comment updates in place on each push.

```yaml
name: codeplumb
on: pull_request
permissions:
  contents: read
  pull-requests: write
jobs:
  comment:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
        with:
          fetch-depth: 0
          ref: ${{ github.event.pull_request.head.sha }}
      - uses: jbknick/codeplumb/action@v<version>
        with:
          version: "<version>"
          sha256: "<checksum from codeplumb-<version>.tgz.sha256>"
```

The Action never fails your build because of a CodePlumb error. See [`action/README.md`](action/README.md) for inputs and options.

## Teams

CodePlumb works alone. If your team runs a team server, you can connect a checkout to it:

```sh
codeplumb team login --server https://team.example.com
codeplumb team link --server https://team.example.com --org acme
codeplumb team status
```

Teammates then share function descriptions, saved views and group boundaries, and the explorer shows everyone's open pull requests, branches and agent sessions and where they collide. Nothing is uploaded until you run `codeplumb upload` or configure the Action to do it. [`docs/TEAM.md`](docs/TEAM.md) explains how to connect and CI, lists every uploaded field, and shows how to leave.

## Privacy

- Everything is local unless you join a team. Indexing and the explorer run locally and make no model calls.
- Files like `.env*`, `*.pem`, `*.key` and `credentials*` are never read.
- The explorer listens only on `127.0.0.1` and needs its per-run token.
- Hooks fail open and never block an edit, commit or push. No hook sends anything to a team server or waits on the network for one.
- If you join a team, an upload carries names, paths, line numbers, edges, hashes and who owns each change. Function bodies, signatures, comments and file contents are never sent, and neither is anything from a fork's pull request. Model-written descriptions go only with `upload --descriptions`, and `team.upload.descriptions` turns them off. `codeplumb upload --dry-run` prints exactly what would go. The full list is in [`docs/TEAM.md`](docs/TEAM.md#what-is-uploaded).

## Status

| Area                                                     | State                                 |
| -------------------------------------------------------- | ------------------------------------- |
| Index, search, reuse guard, MCP server                   | Done                                  |
| Explorer (project map, caller graph, duplicates, review) | Done                                  |
| Page to API to table (TanStack, Hono, oRPC, Drizzle)     | Done                                  |
| Recipes for other stacks                                 | In progress                           |
| Multi-repo workspaces                                    | Done                                  |
| Go, Java, Python, C#, Rust, Clojure                      | Done; Java and Python below some bars |
| Pull request comment                                     | Done                                  |
| Shared map of open changes (needs a team server)         | Done                                  |
| Team views and boundaries (needs a team server)          | Done                                  |
| Collisions between open changes (needs a team server)    | Done                                  |
| `codeplumb_changes` tool (needs a team server)           | Done                                  |
| V2 release                                               | In progress                           |

Details are on the [milestones page](https://github.com/jbknick/codeplumb/milestones).

## Contributing

See [`CONTRIBUTING.md`](CONTRIBUTING.md). Contracts live in [`docs/SPEC.md`](docs/SPEC.md). Report security issues as described in [`SECURITY.md`](SECURITY.md).

```sh
pnpm install && pnpm build
pnpm check
```

## License

[GNU AGPLv3](LICENSE)
