# CodePlumb pull request comment

A GitHub Action for your own repository. On each pull request it posts one comment with the symbols the pull request changes, what consumes them (directly and through other code), the boundaries the change crosses, the risk, and the duplicates the pull request adds. The comment is updated in place on every push, so a pull request never holds more than one. No model calls, no account, free.

This is something CodePlumb ships for your repository. It is not CI for the CodePlumb repository itself, which has no workflow of its own, and CodePlumb never writes a workflow file into your repo: you add the one below.

## Add it

Create `.github/workflows/codeplumb.yml` in your repository. Take `version` and `sha256` from a release of CodePlumb that carries the tarball (its `codeplumb-<version>.tgz.sha256` file holds the checksum):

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
          fetch-depth: 0 # the review reads the base and the head from git history
          ref: ${{ github.event.pull_request.head.sha }}
      - uses: jbknick/codeplumb/action@v0.1.0
        with:
          version: "0.1.0"
          sha256: "<the checksum from codeplumb-0.1.0.tgz.sha256>"
```

The workflow needs `pull-requests: write` to comment and `contents: read` for the checkout, and `fetch-depth: 0` so the base and the head are both in the clone. Do not add `actions/setup-node`: the Action sets up Node 26 itself (step 1 below), so the job runs the same Node whatever the runner has.

Pin `actions/checkout` and this Action by commit SHA if your organization requires it.

## Inputs

| Input          | Required | What it does                                                                                                                                                |
| -------------- | -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `version`      | yes      | The CodePlumb release to install, for example `0.1.0`. The tarball of the release tagged `v<version>` is downloaded.                                        |
| `sha256`       | yes      | SHA-256 of `codeplumb-<version>.tgz`. The install stops if the download, the pinned value and the release's `.sha256` file do not all agree.                |
| `github-token` | no       | The token that posts the comment. Default `github.token`. The workflow needs `pull-requests: write`.                                                        |
| `embed`        | no       | `true` also runs `codeplumb embed` and adds the code-vector tier to the duplicate check. Slow on a large repository. Default `false`: exact and near tiers. |
| `base`         | no       | Base of the range to review. Default: the pull request's base commit.                                                                                       |
| `head`         | no       | Head of the range to review. Default: the pull request's head commit. Check out the same commit (as above), because the duplicate check reads `HEAD`.       |

| `team-server` | no | URL of your team server. With `team-org` and `team-token` set, the Action also uploads (see "Uploading to a team server"). Default empty: nothing is uploaded. |
| `team-org` | no | Your organization's slug on the team server. Default empty. |
| `team-token` | no | The team's CI token. Store it as a secret. Default empty. A pull request from a fork never gets it. |
| `team-branches` | no | `push` also uploads each pushed branch that has no pull request as an in-progress change set, and closes it when the branch is deleted (see "Pushed branches"). Default `off`. |
| `team-boundary-check` | no | `auto` (default) lets the team's boundary mode for the repository decide whether crossing a team boundary fails the job (see "Making boundaries a required check"). `off` keeps boundaries a warning in this workflow, whatever the server says. |

Outputs: `comment` (`created`, `updated`, or `summary` when the review went to the job summary), `comment-url`, and `boundary-check` (`failed` or `passed` when the repository's boundary mode is `check`, empty otherwise).

## What the Action does

1. Sets up Node 26 (`actions/setup-node`, pinned by commit SHA) and installs the release tarball by tag and checksum with `npm ci`. Nothing else is downloaded.
2. Runs `codeplumb init` on the checkout (a cold index; plan for about a minute per 1,000 files on a standard runner, longer on very large repositories). With `embed: true` it then runs `codeplumb embed`.
3. Runs `codeplumb review <base>...<head> --json` and `codeplumb duplicates --since <base> --json` and builds the comment from them. The raw JSON is never posted: the comment is a summary with a cap on every list, and the whole body is kept under 60,000 characters, below GitHub's limit of 65,536. When it still would not fit, the least important sections (consumers, notes, team boundaries, crossings, then the changed-symbol table) are dropped first.
4. Finds its earlier comment on the pull request by the hidden marker `<!-- codeplumb:pr-comment -->` at the start of its body and updates it; otherwise creates one.

The comment says when the blast radius is **structural only**: a repository without a committed `.codeplumb/recipe.json` gets a radius that follows imports, calls and renders, without routes, endpoints or tables. Once the repository commits a recipe (see `codeplumb recipe check` in the main README), the comment shows the same radius as the one developers see locally.

## When CodePlumb fails

The Action fails open: a CodePlumb error never fails your job. If the install (input check, download, checksum, extraction, `npm ci`), `codeplumb init`, `codeplumb embed` or `codeplumb review` fails, or the review is not JSON, the step logs a `::warning` line and exits 0, and the pull request still gets its one comment (the same one, updated in place) saying that the analysis failed and why, in one short line. A duplicate check that fails is reported inside the normal comment. If the checksum of the download does not match, the log has an `::error` line, the tarball is deleted and never run, and the comment says so.

When the install fails, the release tarball (and so its comment script) is not there. The last step then runs `post-failure.sh` from this Action's own folder, which needs only `bash`, `curl` and `node`: it writes the same failure comment, or the job summary when no comment can be posted. A workflow with no pull request and no `base` and `head` inputs (a push, a schedule) simply skips the comment: the comment and embed steps run only when the event carries a pull request, or both inputs are set.

## Uploading to a team server

Uploading is opt-in. With `team-server`, `team-org` and `team-token` all set, a last step (`Upload to the team server`) runs after the index and the comment; with any of them empty the step does not run and nothing is sent. No source leaves the runner: the upload carries what [What is uploaded and what is not](../README.md#what-is-uploaded-and-what-is-not) lists. What it sends depends on the event:

| Event                                              | What happens                                                                                                                                                                                               |
| -------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `push` to the default branch                       | uploads the graph of that branch (`codeplumb upload --force-main`)                                                                                                                                         |
| `push` to another branch                           | `upload skipped: push to <branch> is not the default branch (<default>)`, unless `team-branches` is `push` (see "Pushed branches")                                                                         |
| `delete` of a branch                               | with `team-branches: push`, closes that branch's change set (`codeplumb upload --branch <name> --close`); the index, embed and comment steps are skipped                                                   |
| `pull_request` `opened`, `synchronize`, `reopened` | uploads that pull request's change set (`codeplumb upload --pr <n> --base <sha> --head <sha>`)                                                                                                             |
| `pull_request` `closed`                            | tells the server the pull request closed, and whether it was merged (`--close`, with `--merged` when it was); the index, embed and comment steps are skipped, so a close costs the install and one request |
| `pull_request` from a fork                         | `fork: upload skipped`: nothing is sent, and the token is not used                                                                                                                                         |
| any other action or event                          | `upload skipped: ... does not upload`                                                                                                                                                                      |

On a push there is nothing to review, so the comment and embed steps do not run; the index does, because the upload needs it. If the index failed, a push or a pull request update uploads nothing (`upload skipped: the index failed`); a close still goes through. The step never fails the job: an upload that does not work logs one `::warning title=CodePlumb::upload failed: <reason>` line, with the token never in it. Store the three values as secrets (the server URL and organization are not secret, but then they are one place to change):

```yaml
name: codeplumb
on:
  push:
    branches: [main]
  pull_request:
    types: [opened, synchronize, reopened, closed]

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
          ref: ${{ github.event.pull_request.head.sha || github.sha }}
      - uses: jbknick/codeplumb/action@v0.3.0
        with:
          version: "0.3.0"
          sha256: "<the checksum from codeplumb-0.3.0.tgz.sha256>"
          team-server: ${{ secrets.CODEPLUMB_SERVER }}
          team-org: ${{ secrets.CODEPLUMB_ORG }}
          team-token: ${{ secrets.CODEPLUMB_TOKEN }}
```

The upload step first ships in v0.3.0; an earlier version installs fine but skips the upload with a warning.

Use the `pull_request` event, not `pull_request_target`: a fork's run must not get the secrets, and GitHub does not pass them to a `pull_request` run from a fork, so the three inputs are empty there as well.

## Pushed branches

A teammate can push a branch for days before a pull request exists. With `team-branches: push` (default `off`), a push to any branch other than the default uploads that branch as an in-progress change set: the symbols and files it changes since it left the default branch, and the blast radius of those changes, the same as for a pull request. No function body, signature or source text is sent. When the branch has an open pull request the push uploads nothing (`upload skipped: branch <branch> has an open pull request`), because the pull request's change set covers it; the Action asks GitHub once for that, with `github.token`, and uploads the branch anyway if the question cannot be answered. Deleting the branch closes its change set. The data is as of the push.

The workflow needs three changes from the one above: trigger on every branch and on `delete`, check out with `fetch-depth: 0` (the diff starts at the merge base with the default branch, so the whole history must be there; the Action stops with `no merge base` otherwise), and set the input. Nothing is uploaded from a fork, or when `team-token` is empty.

```yaml
on:
  push:
  delete:
  pull_request:
    types: [opened, synchronize, reopened, closed]

# ... as above, with the checkout at `fetch-depth: 0` and, in the Action's `with:`
#   team-branches: push
```

## Team boundaries in the comment

With the same three inputs (`team-server`, `team-org`, `team-token`), the comment gains a section `### Team boundaries (<n>)` between `Crossings` and `Consumers`. It lists, for each pair of groups, the places where a changed function (or an added import) uses a group that its own team group does not list in `mayUse`: up to 3 items per pair, the number of edges in total, up to 10 pairs, then `and <n> more`. By default it is a warning and never fails the job (see "Making boundaries a required check" for the one switch that changes that). The groups are the team's, read from the server with one request; nothing from the repository is sent, and the team token is used only for that request, never for the comment (the comment still uses `github-token`).

- It is separate from `Crossings`, which lists consumers in another workspace, app or client and server, and is unchanged.
- Without the three inputs, and for a pull request from a fork, there is no request and no section: the comment is exactly what it was.
- If the server cannot be reached or refuses the token, the comment is posted without the section and the log has one `::warning title=CodePlumb::team boundaries unavailable: <reason>` line. The job stays green and the comment is not the failure comment.
- A group name is shown as plain code, so a name cannot add a link, a mention or HTML to the comment. When the comment would be too long, this section goes before `Crossings` does.
- The release you install must include the `codeplumb team boundaries` command; with an older release the step logs the warning above and the section is left out.

## Open changes that touch the same code

With the same three inputs, the comment gains one line, between `Team boundaries` and `Consumers`, when other open changes of your team touch the same code as the pull request:

> 2 other open changes touch the same code as this pull request. Run `codeplumb changes pr:142` or call the `codeplumb_changes` tool with `pr:142` to see them.

- It says a number and where to look, and nothing else: no change, author, function or branch is named in the comment. `codeplumb changes pr:<number>` in a terminal, or the `codeplumb_changes` tool with the same target in an agent, lists them from any checkout.
- The number counts the open changes (pull requests, pushed branches and agent sessions) that change a function or file this pull request also changes, yours included. Changes that only use the same code from the outside are not counted.
- No such change, no line: the comment is exactly what it was. The same holds without the three inputs, for a pull request from a fork, and when the server cannot be reached (the log has one `codeplumb-action: team collisions unavailable: <reason>` line). It never fails the job.
- The release you install must include the `codeplumb team collisions` command; with an older release the line is left out.
- When the comment would be too long, this line goes before `Team boundaries` and `Crossings` do.

## Making boundaries a required check

Boundaries warn by default. A team can set a repository's boundary mode to `check` on its server. Then, when the three team inputs are set and the pull request is not from a fork, the job fails when the pull request crosses a team boundary, so the repository's branch protection can require it. The mode is stored on the server and read from the same request that fetches the team's groups; the Action decides nothing itself. Nothing changes for a repository left on `warn`.

With mode `check`, the `Team boundaries (<n>)` section of the comment starts with a status line, `Boundary check: passed` or `Boundary check: failed (<n> crossings)`. When it fails:

1. The comment is posted first, as always.
2. The job summary gets a `## Boundary check failed` section with one line per crossing (`<from group> → <to group>: <symbol> (<path>)`, up to 20, then `and <n> more`; an import reads `<path> (import)`). Group and symbol names are escaped text.
3. The output `boundary-check` is `failed` (`passed` when there is no crossing) and the comment step exits 1. The log has one plain line saying so and no `::error` line, and no failure comment is posted: this is a result, not a CodePlumb error.

Only a crossing of a team boundary can fail the job. Scope notes, `Crossings`, collisions and duplicates never do. The job also stays green, whatever the mode, when the Action cannot know the mode: the team inputs are empty, the pull request is from a fork, the server cannot be reached or answers an error, the install failed, or the review could not be produced. An unreachable server never fails a pull request.

To require it, run the Action in its own job (the check is the job's status), then in the repository's settings, under Branches (or Rulesets), add a rule for the default branch with "Require status checks to pass" and pick that job by its name, for example `codeplumb`. For a workflow that must not fail on boundaries even when the server says `check`, set `team-boundary-check: off`.

The local hooks never block in any mode. On a repository set to `check`, the end-of-turn note's line for a team crossing ends `Required check in CI.` where it ends `Warn only.` on a repository set to `warn`: it tells the developer that the pull request will fail, and still lets the edit and the commit through. The hook reads the mode from the team cache, as of the last pull, with no network call; with no cache the line ends `Warn only.`.

The release you install must include the `boundary_mode` field in `codeplumb team boundaries --json`; with an older release the mode reads as `warn` and nothing fails.

## Pull requests from forks

GitHub gives a `pull_request` run from a fork a read-only token, so it cannot comment. The Action detects a fork, skips the comment, writes the same text to the job summary and finishes green. The same happens whenever the token is refused for another reason (HTTP 401, 403 or 404 on the comment calls), or when the run is not for a pull request.

The Action is meant for the `pull_request` event. It checks out and indexes the code of the pull request but never runs it, yet do not switch the trigger to `pull_request_target` to get a write token for forks: that runs with the base repository's secrets.

## Trying a build from another place

By default the tarball comes from this repository's releases. To try a tarball published elsewhere (a prerelease in a test repository, say), set `CODEPLUMB_RELEASE_BASE` in the workflow's `env` to the directory URL that holds `codeplumb-<version>.tgz` and its `.sha256` file. `version` and `sha256` are still checked.
