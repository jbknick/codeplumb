# CodePlumb Architecture Gate

Checks each pull request against your architecture rules: cycles, duplicates and boundary crossings. It installs a pinned CodePlumb release, indexes your checkout on your own runner, and reports on the pull request as one comment that is updated on each push, as a check run, or both. No model calls.

## Usage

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
  gate:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
        with:
          fetch-depth: 0
          ref: ${{ github.event.pull_request.head.sha }}
      - uses: jbknick/codeplumb-action@v1
```

The `pull_request_review` trigger re-runs the gate when a review is submitted or dismissed, so a code owner's approval turns a failed check green without a new push.

## Modes and permissions

`mode` is `comment` (the default), `check` or `both`. Each mode needs a fixed set of permissions for the job's token:

| Mode                | contents | checks | pull-requests |
| ------------------- | -------- | ------ | ------------- |
| `comment` (default) | read     | none   | write         |
| `check`             | read     | write  | read          |
| `both`              | read     | write  | write         |

`mode: check` is the least-privilege setup: one check run named `CodePlumb` with an annotation on each new finding, and no comment.

```yaml
permissions:
  contents: read
  checks: write
  pull-requests: read
steps:
  - uses: actions/checkout@v7
    with:
      fetch-depth: 0
      ref: ${{ github.event.pull_request.head.sha }}
  - uses: jbknick/codeplumb-action@v1
    with:
      mode: check
```

The Action never asks for `contents: write`, and nothing it does pushes, tags, labels, merges or edits a workflow. Use the default `github.token`. Read the [security brief](https://github.com/jbknick/codeplumb/blob/main/action/SECURITY-BRIEF.md) for what it runs, reads and writes.

## Approving changes to `.codeplumb/`

A pull request that changes a file under `.codeplumb/` (the rules, waivers and baseline) passes the gate only with an approving review, on its current head commit, from a user who owns `.codeplumb/` in the base commit's `CODEOWNERS`. Where the base commit's rules block anything, a missing approval fails the job; otherwise it is a warning. The pull request's author never counts, and a waiver counts only after the pull request that adds it is merged. See [Approving changes to `.codeplumb/`](https://github.com/jbknick/codeplumb/blob/main/action/README.md#approving-changes-to-codeplumb).

## Inputs

Each input is described in the Action reference. No input is required; `mode` defaults to `comment`.

- [`version`](https://github.com/jbknick/codeplumb/blob/main/action/README.md)
- [`sha256`](https://github.com/jbknick/codeplumb/blob/main/action/README.md)
- [`github-token`](https://github.com/jbknick/codeplumb/blob/main/action/README.md)
- [`embed`](https://github.com/jbknick/codeplumb/blob/main/action/README.md)
- [`base`](https://github.com/jbknick/codeplumb/blob/main/action/README.md)
- [`head`](https://github.com/jbknick/codeplumb/blob/main/action/README.md)
- [`team-server`](https://github.com/jbknick/codeplumb/blob/main/action/README.md)
- [`team-org`](https://github.com/jbknick/codeplumb/blob/main/action/README.md)
- [`team-token`](https://github.com/jbknick/codeplumb/blob/main/action/README.md)
- [`team-branches`](https://github.com/jbknick/codeplumb/blob/main/action/README.md)
- [`mode`](https://github.com/jbknick/codeplumb/blob/main/action/README.md)
- [`team-boundary-check`](https://github.com/jbknick/codeplumb/blob/main/action/README.md)
