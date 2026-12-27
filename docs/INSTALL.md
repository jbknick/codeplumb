# Running the plugin from a clone

This page is for working on CodePlumb. To install it, see the [README](../README.md#installation).

## Install

```sh
git clone https://github.com/jbknick/codeplumb.git
cd codeplumb
pnpm install && pnpm build
claude --plugin-dir /absolute/path/to/codeplumb/plugin
```

`pnpm build` writes `plugin/dist/` (CLI, MCP server, explorer) and `plugin/deps/` (native dependency lockfiles). `--plugin-dir` loads `plugin/` in place, so after a rebuild run `/reload-plugins`. A run from the clone uses the workspace `node_modules` and installs nothing.

Check the manifests without a session: `claude plugin validate plugin` and `claude plugin validate .claude-plugin/marketplace.json`.

Standalone MCP harnesses (Codex, Cursor and the rest) store data under `~/.codeplumb/data`. Set `CODEPLUMB_DATA_DIR` to change it. In Antigravity, the hooks keep data under `PLUGIN_DATA`, as they use `CLAUDE_PLUGIN_DATA` in Claude Code. Antigravity can't add a note to the agent's context, so at the end of a turn with findings the `Stop` hook asks the agent for one more step with the note as the reason.

## Platforms

| Platform                           | Status                            | Notes                                                                                                                                                                                                                                                                                                          |
| ---------------------------------- | --------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| macOS arm64 and x64                | supported                         | All languages (not part of this check).                                                                                                                                                                                                                                                                        |
| Linux arm64 and x64, glibc         | supported                         | All languages (not part of this check).                                                                                                                                                                                                                                                                        |
| Linux arm64 and x64, musl (Alpine) | run in Docker (`node:26-alpine`)  | All languages index and search works. `sqlite-vec` has no musl build, so vector search and the vector duplicate tiers are off. The first-run install runs `node-gyp rebuild` for `better-sqlite3`, so a bare image needs `apk add python3 make g++` (and `git`).                                               |
| Windows x64                        | supported by registry metadata    | Prebuilds exist for every native package; not run for this check. `npx codeplumb` is refused on Windows (the npm package lists `os` darwin and linux); use the plugin bundle.                                                                                                                                  |
| Windows arm64                      | registry metadata only, never run | TypeScript and Clojure index. Go, Java, Python, C# and Rust files are skipped with one `no tree-sitter <Lang> prebuild for <platform>; <Lang> files skipped` line per language, because the `@ast-grep/lang-*` grammars have no Windows arm64 prebuild. No `sqlite-vec` there either, so vector search is off. |

The evidence, commands and image digests are in [`docs/milestones/platforms.md`](milestones/platforms.md); `scripts/platform-musl.sh` repeats the Linux musl run. The musl `sqlite-vec` result and the Windows arm64 package list are what `npm view` and the installed packages show at the pinned versions.

## With a team

CodePlumb works alone. To share a map of open changes, views and boundaries with a team, connect a checkout to a team server with `codeplumb team login` and `codeplumb team link`. [`docs/TEAM.md`](TEAM.md) covers connecting, CI, what is uploaded and what never leaves the machine, and leaving a team.

## First run

An installed plugin has no `node_modules`, so it installs SQLite and the parsers once with your Node's `npm`. Any Node other than 26 stops `bin/codeplumb` with one line saying so.

The npm package (`npx codeplumb`) works the same way: it has no dependencies of its own, copies itself once per release to `~/.codeplumb/data/npm/`, and installs the native packages from there on first use.

The first session prints `CodePlumb: installing dependencies (first run)`. Hooks stay quiet until the install finishes, and the MCP server waits up to 120 s. The packages go under `deps/` in the plugin data directory and survive updates. The embedding runtime installs the first time something is embedded. If an install fails, the error names `logs/deps.log`, and the next command tries again.

## SCIP indexers (precise mode)

Precise mode is on by default: `init` and a full `index` run the SCIP indexer of each language in the repo and read its output. CodePlumb installs none of them. Put the ones you want on `PATH`; the install commands are in the [README](../README.md) under Precise mode. These are the versions the [precise proof](precise-proof.md) ran, so use them or newer, and check `--help` if a command line changes.

Each language below lists the indexer, what it needs at run time, and the failures seen so far with the fix. Versions are those of the proof. Measured numbers are in the [precise proof](precise-proof.md) and `docs/SPEC.md` section 11; anything not measured is marked so.

When an indexer fails, CodePlumb prints one line on stderr ending in `(log: <path>)`. The last 4 KB of the indexer's stderr are in `<dataDir>/scip/<repo>/<lang>.log` (`<lang>.<id>.log` for one shard of several; deleted when the run succeeds). The log may quote source code, so CodePlumb never prints it. There is no retry.

### TypeScript

| Item               | Detail                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Indexer            | `scip-typescript` 0.6.2; override `CODEPLUMB_SCIP_TS`                                                                                                                                                                                                                                                                                                                                                                                                          |
| Install            | `npm i -g @sourcegraph/scip-typescript`                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Run time needs     | Dependencies installed (`npm install`, `pnpm install`): workspace packages and `extends` chains resolve only from `node_modules`. Enough heap: CodePlumb sets `--max-old-space-size` from `precise.maxHeapMb`.                                                                                                                                                                                                                                                 |
| Known failure      | The stderr line and the log give the reason `out of memory`: raise `precise.maxHeapMb` (1024 to 65536; default half the machine's memory, 4 to 16 GB).                                                                                                                                                                                                                                                                                                         |
| Sharding           | A large repo (over `precise.shardFiles`, default 4,000 files) is indexed in several shards by workspace package. A package whose `extends` target is not installed gets a generated tsconfig keeping only `baseUrl` and `paths`, and in any repo a tsconfig whose `extends` does not resolve is not passed (TypeScript would fail it with TS6053): its files go to a generated rest shard. Nothing fails, but install dependencies for fuller type resolution. |
| Generated tsconfig | With no root `tsconfig.json`, CodePlumb writes a generated one under its data folder, because `--infer-tsconfig` crashes on a dangling symlink (#41). Nothing is written into your tree.                                                                                                                                                                                                                                                                       |

### Go

| Item           | Detail                                                                                                                                                                                                                                                                                                                              |
| -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Indexer        | `scip-go` 0.2.10; override `CODEPLUMB_SCIP_GO`                                                                                                                                                                                                                                                                                      |
| Install        | `go install github.com/scip-code/scip-go/cmd/scip-go@latest`                                                                                                                                                                                                                                                                        |
| Run time needs | The Go toolchain and downloadable modules. One run per `go.mod` folder.                                                                                                                                                                                                                                                             |
| Known failure  | scip-go indexes the host `GOOS`. CodePlumb adds a pass for the files the host build excludes (`*_windows.go`, `//go:build linux`, custom build tags), over only the packages that hold them; a `//go:build ignore` file gets no document. `precise.goos` (default none) adds a full pass per module per value, at the cost of time. |
| Measured       | caddy: 26 of 429 files without a document with the host pass alone, 9 with `linux` and `windows` added; scip-go time rose from 11.7 s to 66.9 s.                                                                                                                                                                                    |

### Java

| Item           | Detail                                                                                                                                                                    |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Indexer        | `scip-java` 0.12.3; override `CODEPLUMB_SCIP_JAVA`                                                                                                                        |
| Install        | coursier bootstrap of `com.sourcegraph:scip-java_2.13` (see the [README](../README.md))                                                                                   |
| Run time needs | A JDK that the repo's build supports; scip-java runs your Maven or Gradle build. JDK 21 worked (live proof: [docs/verification/java-live.md](verification/java-live.md)). |
| Known failure  | JDK 27 broke the OpenRewrite plugin in the mybatis-3 Maven build (`Unable to construct Java25Parser`). Point `JAVA_HOME` at a JDK the build supports (21 worked).         |

### Python

| Item           | Detail                                                           |
| -------------- | ---------------------------------------------------------------- |
| Indexer        | `scip-python` 0.6.8; override `CODEPLUMB_SCIP_PYTHON`            |
| Install        | `npm i -g @sourcegraph/scip-python`                              |
| Run time needs | Node. No Python-specific failure has been recorded in the proof. |

### C#

| Item           | Detail                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Indexer        | `scip-dotnet` 0.2.16 (built for .NET 10); override `CODEPLUMB_SCIP_CSHARP`                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Install        | `dotnet tool install -g scip-dotnet`                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Run time needs | A .NET runtime that matches scip-dotnet. CodePlumb sets `DOTNET_ROLL_FORWARD=Major` for the child when it is unset, so the .NET 10 build runs on a newer runtime (the proof used .NET 11). The proof also set `DOTNET_ROOT`; set it if the runtime is not found. CodePlumb does not run `dotnet restore` itself, but scip-dotnet does before it indexes (its `obj/` folders land in your repo, and it needs your NuGet sources); restore the solutions first if the sources are not reachable at index time. |
| Shards         | One run per solution (`.sln`, `.slnx`), plus one per project no solution lists.                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Known failure  | Many files without a document (98 of 386 files had one in cleanarchitecture-ardalis); not diagnosed. The shard plan is not measured: scip-dotnet was not installed where it was written (follow-up #153).                                                                                                                                                                                                                                                                                                    |

### Rust

| Item           | Detail                                                                                                                                                                                                                                                                                                            |
| -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Indexer        | `rust-analyzer scip` (build of 2026-12-05); override `CODEPLUMB_SCIP_RUST`                                                                                                                                                                                                                                        |
| Install        | `rustup component add rust-analyzer`, or your package manager                                                                                                                                                                                                                                                     |
| Run time needs | `cargo` on `PATH`: rust-analyzer loads the workspace through it.                                                                                                                                                                                                                                                  |
| Shards         | One run per Cargo workspace (and per package no workspace holds), because one run loads one workspace.                                                                                                                                                                                                            |
| Known failure  | Files no Cargo target compiles (trybuild cases under `tests/ui/`, files no `mod` reaches) have no document and keep inferred edges. CodePlumb turns on all Cargo features and adds a pass for another operating system when the code names its `cfg` (`#[cfg(windows)]`), which costs one more rust-analyzer run. |
| Measured       | axum: 164 of 310 files (52.9%) have a document with the workspace plan, against 103 (33.2%) with one run.                                                                                                                                                                                                         |

### Clojure

| Item    | Detail                                                                                                      |
| ------- | ----------------------------------------------------------------------------------------------------------- |
| Indexer | `clj-kondo` (v2026.10.26 tested; not SCIP); override `CODEPLUMB_SCIP_CLOJURE`. Exit codes 0, 2 and 3 count. |
| Install | `brew install borkdude/brew/clj-kondo`, or see the clj-kondo install docs                                   |

Clojure has no SCIP indexer. `CODEPLUMB_SCIP_<LANG>` is the absolute path of a binary that is not on `PATH`.

- **Skip it.** `--no-precise` on `init` or `index` skips it for that run. `CODEPLUMB_PRECISE=off` (or `"precise": { "mode": "off" }` in the config) skips it for every run of the process. An explicit `--scip` or `precise.scip` is still read.
- **Fallback.** A missing indexer, a non-zero exit, a timeout (`precise.timeoutMs`, 600000 ms) or no output prints one line on stderr, and that language keeps inferred edges. `init` still succeeds. Git hooks, the working layer and `--files` runs never start an indexer; they read the indexes already in `<data dir>/scip/<repo>/`.
- **Side effects, timing and known failures.** See the README and [`docs/milestones/V2-verify.md`](milestones/V2-verify.md); the toolchain and failures are in the tables above.

## Protocol package

Each release carries `codeplumb-protocol-<version>.tgz` (wire schemas, routes, limits, a test double) and its `.sha256`. It isn't on a registry (only the `codeplumb` CLI and MCP server are on npm). Depend on it by URL and check the checksum:

```json
"@codeplumb/protocol": "https://github.com/jbknick/codeplumb/releases/download/v<version>/codeplumb-protocol-<version>.tgz"
```

It exports `.` and `./testing`, and depends only on `zod`.

## Where the data lives

Each repo gets one data directory, under the plugin data dir Claude Code assigns (`~/.claude/plugins/data/codeplumb-codeplumb/`), in `repos/<hash>/`. Repos listed in one `codeplumb-workspace.json` share `workspaces/<hash>/`. A terminal run from a clone has no plugin data dir and uses `~/.codeplumb/data` instead.

`codeplumb init` prints the directory as `data:` and `codeplumb backlog` as `Data:`, so you can confirm the CLI and the MCP server share a store. To check from a clone's terminal, set `CLAUDE_PLUGIN_DATA` to the `data:` path `/codeplumb:init` printed.

Read-only commands (`backlog`, `usage`, `heal`) and the hooks never create a data directory. Uninstalling the plugin deletes the directory and every index in it.

### After an upgrade

When an update changes the store schema, the first non-hook command rebuilds the index and says why in one line. Hooks leave a stale index alone, and the session-start hook reminds you to run `/codeplumb:init`. The rebuild keeps what was written with model calls (function descriptions, folder overviews, recipe rule drafts, the description backlog and the usage log) and says in a second line how many rows it kept; embeddings are written again by `codeplumb embed`.

To start over, run `codeplumb uninstall` in the repo and then `/codeplumb:init`.

## Describing a large repo

`/codeplumb:init` starts 4 background `describer` agents. Each run ends after 15 claims (about 150 functions) and reports `MORE WORK`. The skill then starts a fresh describer with the same worker id, and the server hands it any batch the last run left unsubmitted. An unsubmitted claim expires after 10 minutes, so `/codeplumb:sync` picks up after an interruption.

`codeplumb backlog --failed` lists failed functions with the rule that rejected them. `--retry-failed` queues them again.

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
