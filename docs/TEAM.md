# Joining a team

CodePlumb works alone. Everything is local unless you join a team: indexing, search, the reuse guard and the explorer run on your machine and send nothing anywhere. This page covers what changes when you connect a checkout to a team server, and lists exactly what is uploaded and what never leaves the machine.

## What joining a team adds

- A shared map of the open pull requests, branches and agent sessions of your teammates, in the explorer's Team layer.
- Shared views and group boundaries, which every teammate sees.
- Collisions: open changes that touch the same code, or code that depends on it.
- Who else is changing a file or function, in `codeplumb changes` and the `codeplumb_changes` tool.
- Function descriptions that a teammate already wrote, so your agent does not write them again.

## Connect

Sign in once on each machine. The command prints a code and a web address; open the address and approve the code.

```sh
codeplumb team login --server https://team.example.com
```

Link each checkout to an organization. Run this once on each machine. It writes to your data directory, never into the repository.

```sh
codeplumb team link --server https://team.example.com --org acme
```

Check the connection. It shows the server, organization, user and repo, whether the server answers, and the age of the local team cache.

```sh
codeplumb team status
```

In CI, pass the server, organization and a CI token to the GitHub Action:

```yaml
- uses: jbknick/codeplumb/action@v<version>
  with:
    version: "<version>"
    sha256: "<checksum from codeplumb-<version>.tgz.sha256>"
    team-server: ${{ secrets.CODEPLUMB_SERVER }}
    team-org: ${{ secrets.CODEPLUMB_ORG }}
    team-token: ${{ secrets.CODEPLUMB_TOKEN }}
```

Or set the variables for any pipeline that runs `codeplumb upload` itself:

```sh
CODEPLUMB_SERVER=https://team.example.com CODEPLUMB_ORG=acme CODEPLUMB_TOKEN="$TOKEN" codeplumb upload
```

The server must be an https URL (http only for `localhost`). The three variables override a link made with `team link`. [`action/README.md`](../action/README.md) lists the other Action inputs.

No team file is committed to the repository. The link, the sign-in and the team cache all live outside your working tree.

## What is uploaded

Nothing is uploaded until you run `codeplumb upload` (or a CI job does), `codeplumb team publish`, or you switch on session uploads (see below). An upload sends the fields in these tables and nothing else. The protocol schemas are strict, so a field that is not in them is refused, and a guard refuses any field that could carry source code.

Most ids hold a repo name and a path, for example `sym:acme/api:src/app.ts#createApp`. That is why the tables say "names and paths" for them.

### Upload request

Every upload starts with a request that holds counts only, then sends the data below in gzipped parts. `codeplumb upload --dry-run` also prints the framing of each part.

| Field          | Example                        | Why it is needed                                                                          |
| -------------- | ------------------------------ | ----------------------------------------------------------------------------------------- |
| `kind`         | `main`                         | Says whether this is the main snapshot or a change set                                    |
| `sha`          | `3f2a...` (40 hex characters)  | The commit the main snapshot was built from                                               |
| `committed_at` | `2026-12-05T10:00:00Z`         | The commit's own time, sent with the health numbers so a chart puts them at the right day |
| `counts`       | `{"files": 24, "symbols": 26}` | Lets the server check it received every record                                            |
| `source`       | `session`                      | Names the origin of an agent session's change set before its parts arrive                 |
| `owner`        | `octocat`                      | The GitHub login that owns a session change set, so the server can check who sends it     |
| `part`         | `1`                            | The number of this part                                                                   |
| `of`           | `3`                            | How many parts the upload has                                                             |
| `t`            | `s`                            | The record type on each line of a part (workspace, file, symbol, edge and so on)          |

### Main snapshot (the default branch)

| Field                       | Example                                      | Why it is needed                                                                     |
| --------------------------- | -------------------------------------------- | ------------------------------------------------------------------------------------ |
| `repo`                      | `acme/api`                                   | Names the project the data belongs to (sent in the request address)                  |
| `sha`                       | `3f2a...` (40 hex characters)                | The commit the snapshot describes                                                    |
| `workspaces[].id`           | `ws:acme/api:@acme/web`                      | Identifies a workspace                                                               |
| `workspaces[].name`         | `@acme/web`                                  | Shows the workspace on the shared map                                                |
| `workspaces[].path`         | `apps/web`                                   | Places the workspace in the repo                                                     |
| `files[].id`                | `file:acme/api:apps/web/src/app.ts`          | Identifies a file                                                                    |
| `files[].path`              | `apps/web/src/app.ts`                        | Places the file on the shared map                                                    |
| `files[].workspace`         | `ws:acme/api:@acme/web`                      | Says which workspace holds the file                                                  |
| `files[].lang`              | `typescript`                                 | Colors the file and picks the right checks                                           |
| `symbols[].id`              | `sym:acme/api:apps/web/src/app.ts#createApp` | Identifies a function, class or other symbol                                         |
| `symbols[].name`            | `createApp`                                  | Shows the symbol by name                                                             |
| `symbols[].kind`            | `function`                                   | Says what kind of symbol it is                                                       |
| `symbols[].lang`            | `typescript`                                 | Names the language of the symbol                                                     |
| `symbols[].path`            | `apps/web/src/app.ts`                        | Places the symbol in a file                                                          |
| `symbols[].workspace`       | `ws:acme/api:@acme/web`                      | Says which workspace holds the symbol                                                |
| `symbols[].line_start`      | `4`                                          | Shows where the symbol starts                                                        |
| `symbols[].line_end`        | `9`                                          | Shows where the symbol ends                                                          |
| `symbols[].exact_hash`      | `06f5df2f...` (32 hex characters)            | Lets teammates see that two functions are identical, without the code                |
| `symbols[].renamed_hash`    | `22d30fc2...` (32 hex characters)            | Lets teammates see a copy that only renamed things; null when there is none          |
| `symbols[].content_key`     | `06f5df2f...:p1`                             | Finds a teammate's description for the same function; null for symbols that get none |
| `edges[].from`              | `sym:acme/api:apps/web/src/app.ts#createApp` | The caller or importer                                                               |
| `edges[].to`                | `ext:react`                                  | The callee, or an external package                                                   |
| `edges[].kind`              | `calls`                                      | Says how the two are linked                                                          |
| `adapter_nodes[].id`        | `ep:acme/api:@acme/api:GET /posts/:id`       | Identifies an endpoint, table or route found by a recipe                             |
| `adapter_nodes[].kind`      | `endpoint`                                   | Says what kind of node it is                                                         |
| `adapter_nodes[].workspace` | `ws:acme/api:@acme/api`                      | Says which workspace holds it                                                        |
| `adapter_nodes[].label`     | `GET /posts/:id`                             | Shows it by name, on one line of at most 200 characters                              |
| `adapter_nodes[].file_id`   | `file:acme/api:apps/api/src/app.ts`          | Links it to the file that defines it; null when none                                 |
| `health`                    | `{"scopes": [...]}`                          | The health numbers of the commit, one record per scope (see "Health numbers" below)  |

### Change set (a pull request, a pushed branch or an agent session)

| Field              | Example                       | Why it is needed                                                         |
| ------------------ | ----------------------------- | ------------------------------------------------------------------------ |
| `id`               | `cs:pr:acme/api#42`           | Identifies the change set                                                |
| `repo`             | `acme/api`                    | Names the project (sent in the request address)                          |
| `source`           | `pr`                          | Says whether it is a pull request, a branch or a session                 |
| `state`            | `in_review`                   | Says how far along the change is                                         |
| `ref`              | `#42`                         | The pull request number, branch name or session id                       |
| `head_ref`         | `feat/search`                 | The branch the change is on                                              |
| `base_branch`      | `main`                        | The branch it targets                                                    |
| `nodes`            | `["file:acme/api:src/a.ts"]`  | The ids of the files and symbols the change edits                        |
| `nodes_total`      | `6000`                        | How many there were, when the list was cut                               |
| `radius[].id`      | `file:acme/api:src/b.ts`      | A file or symbol the change can affect                                   |
| `radius[].hop`     | `2`                           | How many calls or imports away it is                                     |
| `radius[].tier`    | `potential`                   | How strongly it is affected: direct, potential or reachable              |
| `radius[].via_hub` | `false`                       | Marks an entry found only through a widely used file                     |
| `reachable_total`  | `4000`                        | How many far entries there were, when the list was cut                   |
| `estimated`        | `false`                       | Says whether the radius is an estimate                                   |
| `confidence`       | `0.8`                         | How sure an estimate is; the client leaves it out today                  |
| `owner`            | `octocat`                     | The GitHub login of the author, so teammates know who to ask             |
| `title`            | `Add search`                  | The pull request title (the text you wrote; only for pull requests)      |
| `pr`               | `42`                          | The pull request number                                                  |
| `head_sha`         | `3f2a...` (40 hex characters) | The commit the change set was built from                                 |
| `created_at`       | `2026-12-05T10:00:00.000Z`    | When the change was opened                                               |
| `updated_at`       | `2026-12-05T11:30:00.000Z`    | When the change set was last built                                       |
| `links`            | `[]`                          | Links to related items; the client sends an empty list today             |
| `health_delta`     | `{"dup_added": 1, ...}`       | What a pull request changes in health terms (see "Health numbers" below) |
| `drift_counts`     | `{"month": "2026-12", ...}`   | What the gate counted in a CI run (see "Drift counts" below)             |

### Collisions (sent with a pull request when the server accepts them)

| Field               | Example                       | Why it is needed                                   |
| ------------------- | ----------------------------- | -------------------------------------------------- |
| `a`                 | `cs:pr:acme/api#42`           | The first of two open changes that overlap         |
| `b`                 | `cs:branch:acme/api:feat/x`   | The second                                         |
| `tier`              | `direct`                      | How strongly they overlap                          |
| `nodes`             | `["sym:acme/api:src/a.ts#f"]` | Up to 5 ids they share                             |
| `nodes_total`       | `12`                          | How many they share                                |
| `via_hub`           | `true`                        | Marks overlap seen only through a widely used file |
| `own`               | `true`                        | Marks two changes by the same person               |
| `land_first`        | `cs:pr:acme/api#42`           | Advice on which change should merge first          |
| `land_first_reason` | `upstream`                    | Why: upstream, smaller_radius or older             |
| `collisions_total`  | `63`                          | How many there were, when the list was cut to 50   |

### Health numbers (sent when the server accepts them)

The numbers are computed on your machine, from the index, with the same code as `codeplumb health`. The server stores them and computes nothing. Each is a count or a share; there is no name, text or person in them. A server that does not take them is sent the upload without them, and `codeplumb upload` says `health: not sent (server protocol <n>)`.

A main snapshot sends one record per scope (the repo, each of its workspaces and each group), after the other records:

| Field                          | Example                 | Why it is needed                                                       |
| ------------------------------ | ----------------------- | ---------------------------------------------------------------------- |
| `kind`                         | `workspace`             | Says whether the scope is the repo, a workspace or a group             |
| `id`                           | `ws:acme/api:@acme/web` | Names the scope; the id is the one the map already shows               |
| `metrics.functions`            | `120`                   | How many functions the scope holds (tests and generated code left out) |
| `metrics.dup_groups`           | `4`                     | How many groups of exact or near copies reach into the scope           |
| `metrics.dup_functions`        | `9`                     | How many functions of the scope are in such a group                    |
| `metrics.dup_rate`             | `0.075`                 | `dup_functions` divided by `functions`, from 0 to 1                    |
| `metrics.cross_out`            | `31`                    | Uses that leave the scope                                              |
| `metrics.cross_in`             | `18`                    | Uses that enter the scope                                              |
| `metrics.hubs`                 | `1`                     | Functions that very many others use                                    |
| `metrics.max_fan_in`           | `140`                   | The most callers any one function of the scope has                     |
| `metrics.avg_direct_consumers` | `2.4`                   | The mean number of callers per function                                |

A pull request sends one record with six counts and the areas it touches:

| Field              | Example                | Why it is needed                                      |
| ------------------ | ---------------------- | ----------------------------------------------------- |
| `dup_added`        | `2`                    | Duplicate members the change adds or edits            |
| `dup_removed`      | `0`                    | Exact copies the change removes or rewrites           |
| `crossings_added`  | `1`                    | Boundary crossings in the change's blast radius       |
| `radius_direct`    | `3`                    | Functions that call a changed one directly            |
| `radius_potential` | `9`                    | Functions two or three steps away                     |
| `radius_reachable` | `21`                   | Functions further away that can still be reached      |
| `areas`            | `["default:apps/web"]` | The group ids the change touches, sorted, at most 500 |

### Descriptions (only with `codeplumb upload --descriptions`)

A description is one sentence, written by a model on your machine, about what a function does. It is text about code, never code. It can still say something about what the function does, so the switch below turns it off.

| Field                           | Example                                         | Why it is needed                                        |
| ------------------------------- | ----------------------------------------------- | ------------------------------------------------------- |
| `repo`                          | `acme/api`                                      | Names the project                                       |
| `descriptions[].content_key`    | `06f5df2f...:p1`                                | Says which function body the sentence is about, by hash |
| `descriptions[].behavior`       | `Returns the page of posts that match a query.` | The sentence itself                                     |
| `descriptions[].search_terms`   | `["posts", "search"]`                           | Words that help search find the function                |
| `descriptions[].name_fits`      | `true`                                          | Whether the function's name suits what it does          |
| `descriptions[].suggested_name` | `searchPosts`                                   | A better name, when the model has one                   |
| `descriptions[].provenance`     | `model`                                         | Says a model wrote it                                   |
| `descriptions[].model`          | `haiku`                                         | Names the model                                         |
| `descriptions[].prompt_version` | `p1`                                            | Says which prompt version wrote it                      |
| `descriptions[].created_at`     | `2026-12-05T10:00:00.000Z`                      | When it was written                                     |

Once the checkout is linked, `codeplumb config set team.upload.descriptions false` turns descriptions off (the same switch is `upload.descriptions` in the `team` entry of `config.json` in the data directory), and no command sends one. Downloading teammates' descriptions with `codeplumb team sync-descriptions` is not affected: it never uploads.

### Shared views and groups (only with `codeplumb team publish`)

`codeplumb team publish view <id>` and `codeplumb team publish group <id>` send one local view or group that you name. A group holds name patterns, so it can hold paths and symbol ids.

| Field       | Example                                             | Why it is needed                                                   |
| ----------- | --------------------------------------------------- | ------------------------------------------------------------------ |
| `id`        | `billing`                                           | Identifies the group or view                                       |
| `name`      | `Billing`                                           | Shows it in the explorer                                           |
| `selectors` | `[{"type": "glob", "glob": "packages/billing/**"}]` | A group only: says which nodes belong to it                        |
| `mayUse`    | `["core"]`                                          | A group only: the groups it may depend on; null for no rule        |
| `spec`      | `{"view": "project-map"}`                           | A view only: the view type, level, focus, hidden nodes and filters |

### Drift counts (off by default)

`codeplumb report counts` adds up what the turn-end check caught this month, from the local catch log, and shows it as a table. `codeplumb report counts --dry-run` prints exactly the request body a later send would use, and sends nothing. A machine sends its counts only when `team.counts` is `true` in its own config (`codeplumb config set team.counts true`, which needs a `team` block); it is `false` unless you set it, and no environment variable or flag turns it on. The request has these fields:

| Field          | Type           | What it holds                                                                                   | Example            |
| -------------- | -------------- | ----------------------------------------------------------------------------------------------- | ------------------ |
| `month`        | string         | The UTC month the counts are for                                                                | `2026-12`          |
| `source`       | string         | `local` for a machine                                                                           | `local`            |
| `install`      | string, 16 hex | A random id of this machine, kept in `~/.codeplumb/install-id`                                  | `3fa9c1d07be2a845` |
| `rows[].check` | string         | The kind of check: crossings, cycles, duplicates, suppressions, imports or other                | `crossings`        |
| `rows[].group` | string or null | The id of the group from `rules.json` the finding was in, or null                               | `web`              |
| `rows[].event` | string         | `caught` (the check found it), `fixed` (the agent fixed it) or `stale` (still open a day later) | `fixed`            |
| `rows[].count` | integer        | How many, from 0 to 1,000,000                                                                   | `4`                |

A CI run sends the same rows (`source` is `ci`, there is no `install`, and the events are `caught`, `blocked`, `waived` and `existing`) as the last record of a pull request's change set. Never in it: paths, file names, symbol names, the keys of the catch log, session ids, user ids, branch names or code. A group id is the one your `rules.json` already names, and only a valid group id is sent.

#### Counts from CI

When the Action uploads a pull request's change set it also sends that run's gate counts, built on the runner from the gate's own report and nothing else. They follow the team upload the workflow already has (`team-server`, `team-org` and `team-token`): there is no switch of its own, and a pull request from a fork sends nothing. A blocking finding is counted as `blocked`, a warning as `caught`, a waived finding as `waived`, and the findings the baseline already holds as `existing`, per check and group; changes to the policy files themselves are not counted. `codeplumb upload --pr <n> ... --counts <file> --dry-run --summary` prints `drift_counts: <n> rows (month <YYYY-MM>)` for a report. A report that is missing or unreadable, or a server that is too old, sends no counts and says `drift_counts: not sent (<reason>)`; the upload and the job go on.

#### When counts are sent

Counts leave your machine only when you run `codeplumb report send` or `codeplumb team pull`, and only when `team.counts` is `true`. Each sends last month's and this month's counts (the server takes only those two), one request per month, with the same bytes `codeplumb report counts --dry-run --month <m>` prints. It sends nothing when the switch is off, when no team is linked, when you are not signed in as a user (`codeplumb team login`; a CI token does not send local counts) or when the server is too old for the route, and says which. A hook never sends them, `codeplumb team status --pull` never sends them, and neither does the MCP server. A failed send after `team pull` prints `counts not sent: <reason>` and does not change the pull.

### Session change sets (off by default)

Set `team.upload.working` to `true` (`codeplumb config set team.upload.working true`) and the MCP server uploads an agent session's unpushed work as a change set, at most once a minute, in the background. It sends the same fields as a branch change set above (ids, hops, a branch name, a commit and times), never file text. Leave it at `false` and unpushed work stays on your machine.

## What is never uploaded

- Function bodies, signatures and comments.
- File contents.
- Fact sheets (the text a model reads to write a description).
- Embeddings and similarity signatures.
- Environment values, tokens and files such as `.env*`, `*.pem`, `*.key` and `credentials*`.
- Anything from a pull request that comes from a fork. The Action sends nothing for one.
- Your overlay of local names, hidden nodes and private groups, unless you publish one with `codeplumb team publish`.

To check it yourself, run `codeplumb upload --dry-run`. It prints exactly what would be sent, sends nothing and needs no server or token. On stderr it adds a `health:` line (a main snapshot) or a `health_delta:` line (a pull request) with the counts that go with it. Add `--summary` for counts and sizes per field. Add `--branch` or `--pr <n>` to see a change set.

## Where state lives

- The local index and your overlay stay on your machine, in the data directory (see [`docs/INSTALL.md`](INSTALL.md#where-the-data-lives)).
- Team state is on the team server. Your machine keeps a copy in `team-cache.db`, in the same data directory, and refreshes it when the MCP server starts and when it is more than a minute old. Reading the cache never needs the network.
- No hook sends anything to a team server, and no hook waits on the network. Hooks read the local cache. Only `codeplumb upload`, `codeplumb team ...`, the MCP server and the explorer talk to the server.
- Your sign-in is a token in `~/.codeplumb/credentials.json`, readable only by you.

## Leaving a team

1. Run `codeplumb team logout` to delete your stored sign-in.
2. Remove the `team` entry from `config.json` in the checkout's data directory (`codeplumb init` prints the directory as `data:`), and unset `CODEPLUMB_SERVER`, `CODEPLUMB_ORG` and `CODEPLUMB_TOKEN` in any pipeline. With no link, no command contacts a server.
3. Delete `team-cache.db` in the data directory if you want the local copy of team state gone.

What you already uploaded stays on the team server until the team's administrators remove it. Everything on your machine stays as it was.
