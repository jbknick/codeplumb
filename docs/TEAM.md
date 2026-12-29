# Joining a team

CodePlumb works alone. Everything is local unless you join a team: indexing, search, the reuse guard and the explorer run on your machine, and the only thing sent is [anonymous usage analytics](../README.md#usage-analytics), which you can turn off. This page covers what changes when you connect a checkout to a team server, and lists exactly what is uploaded and what never leaves the machine.

## What joining a team adds

- A shared map of the open pull requests, branches and agent sessions of your teammates, in the explorer's Team layer.
- Shared views and group boundaries, which every teammate sees.
- Collisions: open changes that touch the same code, or code that depends on it.
- Who else is changing a file or function, and which other repositories call the endpoints you change, in `codeplumb changes` and the `codeplumb_changes` tool. When the team server has deep collisions off for the repository, this and the collision views show only direct overlaps (the same code), with no advice on which to merge first.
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
- uses: jbknick/codeplumb-action@v1
  with:
    team-server: ${{ secrets.CODEPLUMB_SERVER }}
    team-org: ${{ secrets.CODEPLUMB_ORG }}
    team-token: ${{ secrets.CODEPLUMB_TOKEN }}
```

To pin another CodePlumb release, use `jbknick/codeplumb/action@v<version>` with its `version` and `sha256` inputs.

Or set the variables for any pipeline that runs `codeplumb upload` itself:

```sh
CODEPLUMB_SERVER=https://team.example.com CODEPLUMB_ORG=acme CODEPLUMB_TOKEN="$TOKEN" codeplumb upload
```

The server must be an https URL (http only for `localhost`). The three variables override a link made with `team link`. [`action/README.md`](../action/README.md) lists the other Action inputs.

No team file is committed to the repository. The link, the sign-in and the team cache all live outside your working tree.

## Collisions in the pull request comment

With the three team inputs set, the Action's comment names the open changes that collide with the pull request, the shared code and which should land first. Everyone who can read the pull request sees these branch names, an agent session's owner and the names of the shared code:

```
### Collisions with open changes (3)

- **#412** changes the same code: `slugify`. Land #412 first (less code depends on it).
- branch `feat/checkout` is linked to this pull request through `parsePrice`. Land `feat/checkout` first (this pull request depends on it).
- **#430** is linked to this pull request at a distance: `renderCart`.

<sub>Landing order is advice for each pair.</sub>
```

Collisions cover indexed source code only, so the comment also keeps the [overlap section](../action/README.md#overlap-with-open-pull-requests) for other open pull requests that change the same files. A pull request can be in both sections.

A warning annotation, with numbers only, says when another person's change should land first. The input `landing-order: off` leaves out the advice and the annotation. See [Collisions with open changes](../action/README.md#collisions-with-open-changes).

To hold a pull request until the one that should land first has closed, run the Action a second time with `landing-order: block` and require its check run `CodePlumb landing order`. `codeplumb team landing-order` prints the same answer from a linked checkout. See [Landing order check](../action/README.md#landing-order-check).

## Callers in other repositories

If your organization's owners turned sharing on so that another repository can be named to this one, the comment and `codeplumb changes` here can say which of those repositories call the endpoints a pull request serves, and which other repositories serve, and have an open change to, the endpoints it calls. Sharing has a direction: letting this repository learn about another does not let the other learn about this one. This needs protocol 7 on the server and the endpoint records described under [Endpoints](#endpoints-since-protocol-7). Only method and path shapes are sent, every parameter as `{}`, at most 200 per request and no host, file or code. In the pull request comment they are the records of the change set the Action uploads, plus the routes the pull request removes, read from the files it modifies or deletes at the merge base. For `codeplumb changes` they are the endpoint records of the code your branch changes, including edited tracked files and work not yet pushed, and they go to your team's own server. On both, a route or call is asked about only when the code behind it changed (an unchanged route in a touched file is not); one whose code has no symbol, such as an inline handler, counts by its file. A route is also asked about when the change edits its registration line (for example by adding a middleware argument) or changes its handler in another file, even though the file that registers it is otherwise untouched; an edit on another line of that file is not enough. Where the line is unclear (a chained call, which shares one line between routes with different paths or handlers, or a registration over several lines with the edit on a later line) it asks about nothing for that route. In the pull request comment, an endpoint the change removes is asked about too, from the files at the merge base, and a route whose path or method changes on its registration line is asked about as the old route removed and the new one changed; `codeplumb changes` asks about them too: it reads your own index copy, never changes it, and says `GET /users/{} is removed here and is called by acme/web.`. It does this in a separate process that is stopped when the time runs out, only when the change is small (at most 200 files), the index is built from your current commit and is of moderate size (at most 5,000 files and 64 MB), and enough of the 3 seconds is left; large repositories get the changed routes only. In the pull request comment the same check runs in a separate process too, inside the Action's 180 seconds for the whole lookup: it gets the time left after the head index and 30 seconds kept for the rest, at most 60 seconds, and is stopped then. It is skipped when less than 1.5 seconds would be left, or when the pull request modifies or deletes more than 2,000 files. A repository of about 6,500 files took about 30 seconds to index and under 10 more for this check on a developer machine; a hosted runner is slower, so the clock decides and not a file count, and there is no setting for these values. When it is skipped, the section is printed from the changed routes only, exactly as without the check, and ends with one line: `Removed routes were not checked on this run: the check took too long.` or `...: this pull request changes too many files.` If that leaves the section with no other line, the line alone is printed, under the heading `### Callers in other repositories`, only when a route may have been removed (the pull request deletes an indexed source file, or modifies a file that serves a route); a modified file that no longer serves any route and was not deleted is still missed. Nothing fails, and a slow check never costs the section. In any doubt (a file that does not parse, or one the index skips) it asks only about the code that is there. The lookup is on when a team is linked. `codeplumb config set team.crossRepo false` turns it off for `codeplumb changes` and the tool, and `CODEPLUMB_CROSS_REPO` (set on the Action's step with `env:`) turns it off for the Action when it is `off`, `false`, `no`, `n`, `0`, `disable`, `disabled` or `none` (any case); off means no request at all. Another value leaves the lookup on, and `codeplumb changes` says so once. In `codeplumb changes` the lookup has 3 seconds in all, from the start: the handshake, reading the diff, the removed-route pass and the request. A server older than protocol 7 gets no request, and a lookup that fails (refused, not found, too slow, too large, not valid) leaves the section out (a pull request comment whose lookup was stopped at the Action's time limit says that it did not finish) and never fails the job or changes the command's exit code.

For a **private** repository, whose readers are the repository's own, the comment names the other repositories and their pull requests:

```
### Callers in other repositories (3)

- `GET /sessions/{}` is removed here and is called by `acme/web`.
- `GET /users/{}` is called by `acme/web`. `acme/web#77` also changes that call.
- `GET /users/{}` is called by `acme/mobile`.

### Endpoints changed in other repositories (1)

- `GET /users/{}` is served by `acme/api`. `acme/api#31` changes it.
```

For a **public** repository, an `internal` one, or when the event does not say that the repository is private, the comment shows counts only, never a name or a number, because anyone can read it and a repository of your team may be private:

```
- `GET /users/{}` is called from 2 other repositories.
```

A match that rests on a call whose base URL was not read (it came from an environment variable, or from somewhere the index cannot follow) is worded as possible: `may be called by`, `may be served by`. The same word is used when this repository's own call has no readable base. A certain and a possible match for the same repository collapse to the certain one. Each section shows at most 10 lines, then `and <n> more`. The server's text is shown as code and never as a link, and a pull request is written `acme/web#77`.

`codeplumb changes` (and the `codeplumb_changes` tool) with no target adds the same lines for the checked-out branch, as plain text, in a `cross_repo` list. It is the one network call of `codeplumb changes`, limited to 3 seconds, and it asks the server as the signed-in user. The server answers a user only about repositories that user may see, so the lines name repositories and pull requests: you are reading your own team's data on your own machine. The tool returns the same data to the agent you run, so keep the names in the conversation and do not copy them into a public place. Nothing is cached: a lookup that fails leaves `cross_repo` empty.

A re-run of an old workflow run uses that run's old event payload, so it decides names by what the repository was then. A comment written while the repository was private stays, with its edit history, if the repository is later made public: remove it if that matters.

## Gate pull requests in CI

The Action's gate runs `codeplumb check` on each pull request, on your own runner, in every mode (`comment`, `check` or `both`; the mode only picks where results show). Copy a workflow: [`comment.yml`](../action/examples/comment.yml) (the default, `pull-requests: write`), [`check.yml`](../action/examples/check.yml) (the least-privilege setup: `contents: read`, `checks: write`, `pull-requests: read`) or [`both.yml`](../action/examples/both.yml). Every check is a warning until your team sets it to `block`, and the policy, waivers, baseline and `CODEOWNERS` are read from the pull request's base commit, so a pull request cannot loosen its own rules.

### Block a rule

```sh
codeplumb rules mode cycles block
codeplumb rules mode <group-id> block
```

The first sets `checks.cycles`; the other checks are `duplicates`, `suppressions` and `crossings`. The suppression check finds new lint and type-check disable comments, skipped and deleted tests, loosened rule files, a new `as any` or `as unknown as` in non-test code, and test cases or assertions removed from a test file. The last two never block, even with `suppressions` at `block`: they are warnings. A group's `block` makes crossings out of that group fail. The command prints `Set checks.cycles to block.` or `Set group <id> mode to block.`, and writes `.codeplumb/rules.json` (version 2). Commit it. A block on a crossing, cycle or duplicate is refused when no indexed language reaches the 0.97 edge precision bar, and a file whose language is below it stays a warning with `block not applied: <lang> edge precision <p> is below 0.97`.

The order is baseline first, then block. With `checks.cycles: block` and no baseline file at the base, every cycle that holds a changed file blocks, so run `codeplumb baseline write` and commit the file before you set `cycles` or `duplicates` to `block`.

### Old findings: the baseline

```sh
codeplumb baseline write
```

records the key of every import cycle and duplicate the repo has now in `.codeplumb/baseline.json` (hashes only) and prints `Baseline: <c> cycle(s), <d> duplicate(s) written to .codeplumb/baseline.json.` Add `--dry-run` to print the file and write nothing, or `--json` for a summary. A finding whose key is in the base commit's baseline is counted as existing and never blocks. If the base has no `baseline.json`, every cycle that holds a changed file still blocks when `cycles` is `block`. If the file is there but invalid (not JSON, or the wrong shape), `check` warns on stderr naming the file and does not use it as a ratchet: the gate cannot tell old cycles and duplicates from new ones, so they are reported as warnings with a note and do not block for that run (the run exits 0 unless another check blocks). A cycle that holds a file the pull request adds, and a duplicate whose new function is in an added file, cannot be in any baseline and still block. The turn-end `(Required in CI)` marker does not read the baseline, so it can still mark a cycle that the gate will only warn about. Fix the file on the base branch to get the ratchet back.

### Waive one finding

```sh
codeplumb check --json
codeplumb waive <key> --reason "<why>" --days 30
```

The key is the `key` of the finding in the JSON (16 hex characters). `--reason` is one line of 1 to 200 characters; `--days` is 1 to 90 (default 30). The command adds the waiver to `.codeplumb/waivers.json` and prints `Waived <key> (<check>) until <date>.`, then says to commit the file. A waiver counts only from the base commit's `waivers.json`, so a waiver added in a pull request shows as a warning, `waiver added: <key> (<check>), expires <date>: <reason>; does not count until its pull request is merged to the base branch`, and counts after that pull request is merged. Approval never changes that.

### Who approves rule changes

A pull request that changes a file under `.codeplumb/` needs an approving review, on its current head commit and not by its author, from an owner of `.codeplumb/` in the base commit's `CODEOWNERS`, for example `/.codeplumb/ @lead-ana`. Where the base commit's rules block anything, a missing approval fails the job; otherwise it is a warning. With blocking rules and no `CODEOWNERS` file, a `.codeplumb/` change fails as unapproved. The review re-runs the job when it is submitted or dismissed.

An owner that is a team cannot be checked by the workflow token, and the gate warns `cannot verify team owners; require code owner review in branch protection`. With a team-owned `.codeplumb/` the approval cannot be verified, so require review from code owners in branch protection. This changes nothing for waivers, which count only after merge.

### What the agent sees at turn end

At the end of a turn, the check reads the same base copy of `rules.json`. A finding of a rule set to `block` is marked `(Required in CI)` in the agent's note, and the agent is sent back to fix it at most 2 times per turn. After that the agent is told `CodePlumb: <n> finding(s) marked Required in CI will fail this pull request's CodePlumb check until fixed or waived.` and the turn ends. Edit-path hooks, commits and MCP tools never block, and you are never blocked.

### Exit codes of codeplumb check

| Exit code | Meaning                                                     |
| --------- | ----------------------------------------------------------- |
| `0`       | No blocking finding (warnings are allowed)                  |
| `1`       | At least one blocking finding                               |
| `2`       | Usage error (an unknown flag or ref, or two output formats) |

An internal CodePlumb error exits `0` and the JSON output has a `"failed"` field, so a CodePlumb problem never fails a job. Add `--json` or `--sarif` to choose the output, and `--base <ref>` or `--policy-from <ref>` to choose the commits.

## What is uploaded

Nothing is uploaded until you run `codeplumb upload` (or a CI job does), `codeplumb team publish`, `codeplumb origin --upload` (or the Action's upload step, for a fix pull request), or you switch on session uploads (see below). An upload sends the fields in these tables and nothing else. The protocol schemas are strict, so a field that is not in them is refused, and a guard refuses any field that could carry source code.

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
| `endpoints[].side`          | `serves`                                     | Says whether the repo serves an endpoint or calls one (see "Endpoints" below)        |
| `endpoints[].method`        | `GET`                                        | The HTTP method, or `*` for any                                                      |
| `endpoints[].segs`          | `["api", "users", "{}"]`                     | The path as segments; a parameter is `{}`, never its name                            |
| `endpoints[].file_id`       | `file:acme/api:apps/api/src/app.ts`          | The file where the endpoint is declared or called                                    |
| `endpoints[].symbol_id`     | `sym:acme/api:apps/api/src/app.ts#getUser`   | The function that declares or makes it; null when none                               |
| `endpoints[].base_unread`   | `true`                                       | Marks a call whose base URL was not read, so a match is only a possible caller       |
| `rule_uses[].rule`          | `no-moment`                                  | Names a forbid rule your team wrote, so a chart can follow it (see "Rule uses")      |
| `rule_uses[].uses`          | `12`                                         | How many uses of the rule the code still has                                         |
| `rule_uses[].files`         | `5`                                          | In how many files                                                                    |

### Change set (a pull request, a pushed branch or an agent session)

| Field                     | Example                            | Why it is needed                                                                |
| ------------------------- | ---------------------------------- | ------------------------------------------------------------------------------- |
| `id`                      | `cs:pr:acme/api#42`                | Identifies the change set                                                       |
| `repo`                    | `acme/api`                         | Names the project (sent in the request address)                                 |
| `source`                  | `pr`                               | Says whether it is a pull request, a branch or a session                        |
| `state`                   | `in_review`                        | Says how far along the change is                                                |
| `ref`                     | `#42`                              | The pull request number, branch name or session id                              |
| `head_ref`                | `feat/search`                      | The branch the change is on                                                     |
| `base_branch`             | `main`                             | The branch it targets                                                           |
| `nodes`                   | `["file:acme/api:src/a.ts"]`       | The ids of the files and symbols the change edits                               |
| `nodes_total`             | `6000`                             | How many there were, when the list was cut                                      |
| `radius[].id`             | `file:acme/api:src/b.ts`           | A file or symbol the change can affect                                          |
| `radius[].hop`            | `2`                                | How many calls or imports away it is                                            |
| `radius[].tier`           | `potential`                        | How strongly it is affected: direct, potential or reachable                     |
| `radius[].via_hub`        | `false`                            | Marks an entry found only through a widely used file                            |
| `reachable_total`         | `4000`                             | How many far entries there were, when the list was cut                          |
| `estimated`               | `false`                            | Says whether the radius is an estimate                                          |
| `confidence`              | `0.8`                              | How sure an estimate is; the client leaves it out today                         |
| `owner`                   | `octocat`                          | The GitHub login of the author, so teammates know who to ask                    |
| `title`                   | `Add search`                       | The pull request title (the text you wrote; only for pull requests)             |
| `pr`                      | `42`                               | The pull request number                                                         |
| `head_sha`                | `3f2a...` (40 hex characters)      | The commit the change set was built from                                        |
| `created_at`              | `2026-12-05T10:00:00.000Z`         | When the change was opened                                                      |
| `updated_at`              | `2026-12-05T11:30:00.000Z`         | When the change set was last built                                              |
| `links`                   | `[]`                               | Links to related items; the client sends an empty list today                    |
| `health_delta`            | `{"dup_added": 1, ...}`            | What a pull request changes in health terms (see "Health numbers" below)        |
| `drift_counts`            | `{"month": "2026-12", ...}`        | What the gate counted in a CI run (see "Drift counts" below)                    |
| `endpoints[].side`        | `calls`                            | Says whether the change serves an endpoint or calls one (see "Endpoints" below) |
| `endpoints[].method`      | `GET`                              | The HTTP method, or `*` for any                                                 |
| `endpoints[].segs`        | `["api", "users", "{}"]`           | The path as segments; a parameter is `{}`, never its name                       |
| `endpoints[].file_id`     | `file:acme/web:src/api.ts`         | The file where the endpoint is declared or called                               |
| `endpoints[].symbol_id`   | `sym:acme/web:src/api.ts#loadUser` | The function that declares or makes it; null when none                          |
| `endpoints[].base_unread` | `true`                             | Marks a call whose base URL was not read, so a match is only a possible caller  |

### Endpoints (since protocol 7)

For each endpoint a repository serves or calls, the main snapshot and a pull request's change set can carry one small record: a side (`serves` or `calls`), a method, the path as segments, and the ids of the file and function it comes from. A path parameter's name is dropped (`/users/:id` is `["users", "{}"]`), and at least one segment is literal. A call whose base URL could not be read (it comes from an environment variable, or from somewhere the index cannot follow) is marked `base_unread: true`, and a comment built on it says "possible" caller. The marker is only ever `true`, only on a call, and holds no host name, URL or variable name. A record never holds a request or response body, a signature, a query string, a header, an environment-variable name or a host name (a literal path segment is sent as written, so a secret typed into a path would be sent), and a segment holds no `/`, `?`, `#`, braces, spaces or control characters. A main snapshot holds at most 20,000 records and a change set at most 2,000, and a path at most 32 segments of at most 100 characters.

A team server uses them to answer one question: which other repositories of your organization serve, or call, the same method and path. It only looks rows up. A repository that asks is told about another only after an owner turns sharing on in that direction, which gives the asking repository access to the other one's matches and not the reverse. The answer names a repository and, when a pull request changes the record, its number. `codeplumb upload` builds the records from the index, and only for a server that speaks protocol 7; an older server gets the upload it always got. A `serves` record comes from each endpoint with a method and a path (a remote procedure has no path and gives none). A `calls` record comes from each request whose path the index read, written as the caller wrote it: a call that links to an endpoint, and a call that links to none or to several. A call with no readable path (a path built from a variable, or a URL for another host) gives none. Only the path after the host is sent. The query string and fragment are cut, and a record is left out, never sent, when its first segment looks like a scheme (`https:`), user-info (`user:pass@host`) or a host name (a dotted name with a letters-only ending and more path after it, or a name with a port or an IP address); `/v1.2/users`, `/swagger.json` and `/users/@me` are kept. A literal path segment is sent as written, so a secret written into a path (`/hooks/<token>/x`) would be sent; what is never sent is a host name, query string, fragment, body, environment-variable name or source text. A path that starts with `//` is read as a host and left out. Known missed links: a catch-all route (`*`, `[...rest]`) is one `{}` segment, a base that carries a path prefix and was not read leaves the call without that prefix (the record is marked `base_unread`), case is not folded, and a route segment that mixes a parameter with text (`:id.json`) matches wider than the route. A record is also left out when no segment is literal, when its method is not one of `GET`, `POST`, `PUT`, `PATCH`, `DELETE`, `HEAD`, `OPTIONS` or any (`*`), or when the protocol's segment rules refuse it (a character it excludes, a segment over 100 characters, more than 32 segments); this never fails the upload. An optional parameter (`/users/:id?`) gives two records, with and without it. A change set carries the records of the files the change touches only, so a server can compare them with `main`. More than 20,000 records (2,000 for a change set) are not sent: one line names the limit and the rest of the upload goes as before. `codeplumb upload --dry-run` prints the records, and its stderr says how many there are and how many were left out and why.

### Rule uses (off by default, since protocol 8)

A main snapshot can say how many uses each forbid rule of your repository still has, so your team server can chart a migration (a rule that bans `moment` going from 40 uses to 12) over time. Each record holds three things: the rule's id, how many matches it has, and in how many files. It never holds the rule's message, its pattern, its `use` text, a file path or any code. **The rule id is text your team wrote, and it is uploaded as written**, so keep ids to what you are happy to show your team server (an id is lowercase letters, digits and dashes, at most 64 characters; a rule whose id does not fit is skipped and counted, never sent, and does not fail the upload).

The uses are counted with the built-in settings, not your `exclude` list, so the same commit gives the same numbers on every machine. Nothing is sent unless you ask for it: with `codeplumb config set team.upload.counts true` (it is `false` unless you set it; no environment variable turns it on), with `codeplumb upload --rule-uses` for that one upload, or, in CI, with the GitHub Action's input `team-rule-uses: on` (the Action has no `team` config of your machine; see [action/README.md](../action/README.md#uploading-to-a-team-server)). Then it also takes that the repository has at least one forbid rule, and the server speaks protocol 8; an older server gets the upload it always got, with no record and no message. A rule whose pattern runs out of time sends no record. At most 200 records are sent (the first 200 by rule id), in rule id order, so a resend is byte-identical, and a change set carries none. The uses are counted over the committed files of `HEAD`, the same files `codeplumb rules stats` reads. `codeplumb upload --dry-run` prints the records, and its stderr says how many were left out and why.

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
| `metrics.large_files`          | `3`                     | Files over the line limit of your rules file (default 600)             |
| `metrics.max_file_lines`       | `1180`                  | The line count of the largest file of the scope                        |

`metrics.large_files` and `metrics.max_file_lines` need a server that speaks protocol 9; a server on protocol 8 is sent the same records with the other nine numbers only, and no message. A scope that has a file with no recorded line count (an index made before CodePlumb recorded line counts, until the file is indexed again) sends neither number, never a zero. Tests and generated files are not counted, as in the size check.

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

### Bug-origin report (only for a fix pull request, with `codeplumb origin --upload` or the Action's upload step)

It is sent only for a fix pull request, by `codeplumb origin --upload`, by the Action's upload step when the team inputs are set, or by the agent tool `codeplumb_origin_upload` when it is called. The tool is on by default (`team.originUpload`, `true`): `codeplumb config set team.originUpload false` (which needs a `team` block) turns it off on this machine. A call is refused at once, and the tool leaves the tool list at the next server start; turning it back on lists it again at the next server start. The command and the Action do not read this setting. The report lists the likely and possible causes of the bug: earlier changes that touched the same lines. It holds the pull request numbers and titles of those earlier changes, file paths, function names, line numbers, commit ids and dates, never file contents. A title is text from the pull request and is marked as untrusted. An explanation, when one is attached (the Action attaches none), is text a model on your machine wrote about the report. The body is at most 64 KiB, and a server that does not know the route gets no request.

| Field                           | Example                                          | Why it is needed                                 |
| ------------------------------- | ------------------------------------------------ | ------------------------------------------------ |
| `report.fix.pr`                 | `142`                                            | The pull request the report is filed under       |
| `report.fix.base`, `head`       | `3f2a...` (40 hex characters)                    | The commits the fix spans                        |
| `report.fix.untrusted_title`    | `Fix off-by-one in range parsing`                | Shows the fix in a list                          |
| `report.likely[]`, `possible[]` | paths, symbols, lines, commit ids, titles, dates | The earlier changes that may have caused the bug |
| `explanation`                   | text, or `null`                                  | Says why each lead is worth checking             |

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

Counts of several worktrees or clones of one repository on your machine are added together: each send keeps that worktree's numbers (check, group, event and count only) under `~/.codeplumb/counts/` and sends the sum, so sending from one worktree does not replace what another sent. A worktree adds its numbers when it sends; one removed before it ever sent is not counted.

Counts leave your machine only when you run `codeplumb report send` or `codeplumb team pull`, and only when `team.counts` is `true`. Each sends last month's and this month's counts (the server takes only those two), one request per month, with the same bytes `codeplumb report counts --dry-run --month <m>` prints. It sends nothing when the switch is off, when no team is linked, when you are not signed in as a user (`codeplumb team login`; a CI token does not send local counts) or when the server is too old for the route, and says which. A hook never sends them, `codeplumb team status --pull` never sends them, and neither does the MCP server. A failed send after `team pull` prints `counts not sent: <reason>` and does not change the pull.

### Session change sets (off by default)

Set `team.upload.working` to `true` (`codeplumb config set team.upload.working true`) and the MCP server uploads an agent session's unpushed work as a change set, at most once a minute, in the background. It sends the same fields as a branch change set above (ids, hops, a branch name, a commit and times), never file text. Leave it at `false` and unpushed work stays on your machine. When a session collides with a pull request, the Action's comment shows its owner and the names of the shared code to everyone who can read that pull request (see [Collisions in the pull request comment](#collisions-in-the-pull-request-comment)).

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
