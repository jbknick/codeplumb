# CodePlumb Action security brief

## What it runs

- The CodePlumb release tarball, run only if its SHA-256 checksum matches.
- `actions/setup-node`, pinned by commit.
- `codeplumb init`, `check`, `review`, `duplicates`, `recipe drift`, `embed` if asked, and with the team inputs `upload`, `team boundaries` and `team collisions`.
- With `landing-order: block`, only `codeplumb team landing-order`.

With the default `precise: off`, no indexer of the runner is started and nothing of the repository is run: no code, build or script. `precise: on` starts the runner's precise indexers; those for Java, .NET and Rust run the repository's build, and clj-kondo runs its `.clj-kondo` hooks, so turn it on only for pull requests from people you trust (not forks). No model calls.

The Action runs on your own GitHub runner. Pin it by its full 40-character commit SHA (`jbknick/codeplumb-action@<sha>`), not a tag.

## Permissions

| Mode                | contents | checks | pull-requests |
| ------------------- | -------- | ------ | ------------- |
| `comment` (default) | read     | none   | write         |
| `check`             | read     | write  | read          |
| `both`              | read     | write  | write         |

The default comment mode needs pull-requests: write. mode: check is the least-privilege setup: contents: read, checks: write, pull-requests: read.

A `landing-order: block` job needs `contents: read`, `checks: write` and `pull-requests: read`. It reads open pull requests and writes the landing order check runs.

It never asks for contents: write, and nothing it does pushes, tags, labels, merges or edits a workflow. Tests enforce the call lists in `src/permissions.ts`.

## What it reads

- The checkout, to index it.
- The base commit's rules, waivers, baseline and `CODEOWNERS`, with `git show`, never the head's. A pull request cannot change its own policy.
- The pull request's reviews (who approved which commit), with `pull-requests: read`, only when it changes a file under `.codeplumb/`.
- The workflow's pull request event.
- For the overlap section: changed file names of up to 20 open pull requests on the same base, by one `git fetch`, or the GitHub API on a shallow checkout.

## What it writes

- One pull request comment, in `comment` (the default) or `both`.
- One check run named `CodePlumb`, in `check` or `both`.
- With `landing-order: block`, the `CodePlumb landing order` check runs.
- The job summary and step outputs.

Nothing is written to the repository.

## What leaves the runner

Nothing, unless `team-server`, `team-org` and `team-token` are all set. Then the data in [What is uploaded](../docs/TEAM.md#what-is-uploaded) goes to that server, never file contents.

## Tokens

- The workflow token (`github.token`) goes only to the run's GitHub API and server addresses.
- It is never logged or passed as an argument, and is removed from the environment of every process the Action starts, except one `git fetch` from the repository's own address.
- The team token reaches only calls to the team server, through their environment.
- The Action warns about a personal token or a write scope. When GitHub refuses a call, the log names the missing permission.

## Forks

A pull request from a fork gets a read-only token and no secrets: it writes no comment or check run and uploads nothing. A later landing order run marks it neutral. Use the `pull_request` event, never `pull_request_target`.

## When it fails

It fails open: a CodePlumb error is a neutral result and never fails the job. Only a blocking finding under the base commit's policy does, including a missing code owner approval for a change to `.codeplumb/`, where the base commit's rules block anything.

## Reporting a problem

See [SECURITY.md](../SECURITY.md).
