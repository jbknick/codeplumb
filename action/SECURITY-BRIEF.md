# CodePlumb Action security brief

## What it runs

- The CodePlumb release tarball, checked against its SHA-256 checksum. On a mismatch it is never run.
- `actions/setup-node`, pinned by commit.
- `codeplumb init` (indexes the checkout), `codeplumb check`, `codeplumb review` and `codeplumb duplicates`.
- With `landing-order: block`, only `codeplumb team landing-order`.

It never runs the repository's code, builds or scripts, and makes no model calls.

The Action runs on your own GitHub runner. To pin it, use its full 40-character commit SHA (`jbknick/codeplumb-action@<sha>`), not a tag.

## Permissions

| Mode                | contents | checks | pull-requests |
| ------------------- | -------- | ------ | ------------- |
| `comment` (default) | read     | none   | write         |
| `check`             | read     | write  | read          |
| `both`              | read     | write  | write         |

The default comment mode needs pull-requests: write. mode: check is the least-privilege setup: contents: read, checks: write, pull-requests: read.

A `landing-order: block` job needs `contents: read`, `checks: write` and `pull-requests: read`. It lists and reads open pull requests and keeps a `CodePlumb landing order` check run on each head commit.

It never asks for contents: write, and nothing it does pushes, tags, labels, merges or edits a workflow. Tests fail on any call outside the lists in `src/permissions.ts`.

## What it reads

- The checkout, to index it.
- The base commit's rules, waivers, baseline and `CODEOWNERS`, with `git show`, never the head's. A pull request cannot change the policy that judges it.
- The pull request's reviews (who approved which commit), through the GitHub API with `pull-requests: read`, only when the pull request changes a file under `.codeplumb/`.
- The workflow's pull request event.
- For the overlap section: up to 20 open pull requests on the same base branch and the names of the files they change, by one `git fetch`, or the GitHub API on a shallow checkout.

## What it writes

- One pull request comment, in `comment` (the default) or `both`.
- One check run named `CodePlumb`, in `check` or `both`.
- With `landing-order: block`, the `CodePlumb landing order` check runs.
- The job summary and step outputs.

Nothing is written to the repository.

## What leaves the runner

Nothing, unless `team-server`, `team-org` and `team-token` are all set. Then the graph and change sets in [What is uploaded](../docs/TEAM.md#what-is-uploaded) go to that server, never file contents.

## Tokens

- The workflow token (`github.token`) is used for the GitHub calls above and goes only to the run's GitHub API and server addresses.
- It is never logged or passed as a command argument. It is removed from the environment of every process the Action starts, except one `git fetch` from the repository's own address, which gets it through its environment.
- The team token reaches only the one call that talks to the team server, through that process's environment.
- The Action warns about a personal token or a write scope. When GitHub refuses a call, the log names the missing permission.

## Forks

A pull request from a fork gets a read-only token and no secrets: its run writes no comment or check run and uploads nothing. A later landing order run marks it neutral. Use the `pull_request` event, never `pull_request_target`.

## When it fails

It fails open: a CodePlumb error never fails the job and is reported as a neutral result. Only a blocking finding, under the policy of the base commit, fails it. That includes a missing code owner approval for a change to `.codeplumb/`, where the base commit's rules block anything.

## Reporting a problem

See [SECURITY.md](../SECURITY.md).
