# CodePlumb Action security brief

## What it runs

- The CodePlumb release tarball, downloaded by version and checked against its SHA-256 checksum. A mismatch stops the install and the tarball is never run.
- `actions/setup-node`, pinned by commit.
- `codeplumb init` (indexes the checkout), `codeplumb check`, `codeplumb review` and `codeplumb duplicates`.

It parses the repository and never runs its code, builds or scripts. It makes no model calls.

The Action runs on your own GitHub runner. To pin the Action itself, reference it by its full 40-character commit SHA (`jbknick/codeplumb-action@<sha>`) instead of a tag.

## Permissions

| Mode                | contents | checks | pull-requests |
| ------------------- | -------- | ------ | ------------- |
| `comment` (default) | read     | none   | write         |
| `check`             | read     | write  | read          |
| `both`              | read     | write  | write         |

The default comment mode needs pull-requests: write. mode: check is the least-privilege setup: contents: read, checks: write, pull-requests: read.

It never asks for contents: write, and nothing it does pushes, tags, labels, merges or edits a workflow. A test runs each mode against a fake GitHub API and fails on any call outside the list in `src/permissions.ts`.

## What it reads

- The checkout, to index it.
- The rules, waivers and baseline of the base commit, with `git show`. A pull request cannot change the policy that judges it.
- The base commit's `CODEOWNERS`, with `git show`, never the head's.
- The pull request's reviews (who approved which commit), through the GitHub API with `pull-requests: read`, only when the pull request changes a file under `.codeplumb/`.
- The pull request event of the workflow.
- For the overlap section: up to 20 open pull requests on the same base branch and the names of the files they change, by one `git fetch`, or the GitHub API on a shallow checkout.

## What it writes

- One pull request comment, in `comment` (the default) or `both`.
- One check run named `CodePlumb`, in `check` or `both`.
- The job summary and the step outputs.

Nothing is written to the repository.

## What leaves the runner

Nothing, unless `team-server`, `team-org` and `team-token` are all set. Then the graph and change sets described in [What is uploaded](../docs/TEAM.md#what-is-uploaded) are sent to that server, never file contents.

## Tokens

- The workflow token (`github.token`) is used for the GitHub calls above and goes only to the run's GitHub API and server addresses.
- It is never logged or passed as a command argument. It is removed from the environment of every process the Action starts, except one `git fetch` from the repository's own address, which gets it through its environment.
- The team token reaches only the one call that talks to the team server, through that process's environment.
- The Action warns when the token is a personal token, or a classic token with a write scope. When GitHub refuses a call, the log names the permission to add to the job.

## Forks

A pull request from a fork gets a read-only token and no secrets, so the Action creates no comment or check run and uploads nothing. Use the `pull_request` event, never `pull_request_target`.

## When it fails

It fails open: a CodePlumb error never fails the job and is reported as a neutral result. Only a blocking finding, under the policy of the base commit, fails it. That includes a missing code owner approval for a change to `.codeplumb/`, where the base commit's rules block anything.

## Reporting a problem

See [SECURITY.md](../SECURITY.md).
