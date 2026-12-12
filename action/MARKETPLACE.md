# CodePlumb Architecture Gate

Checks each pull request against your architecture rules: cycles, duplicates and boundary crossings. It installs a pinned CodePlumb release, indexes your checkout on your own runner, and reports on the pull request as one comment that is updated on each push, as a check run, or both. The job fails only on a rule your team set to block. No model calls.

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
  codeplumb:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
        with:
          fetch-depth: 0
          ref: ${{ github.event.pull_request.head.sha }}
      - uses: jbknick/codeplumb-action@v1
```

Copy it to `.github/workflows/codeplumb.yml`. The `fetch-depth: 0` checkout gives the Action the base and head commits.

## Modes

The gate runs in every mode; the mode only picks where results show. The default comment mode needs pull-requests: write. mode: check is the least-privilege setup: contents: read, checks: write, pull-requests: read.

| Mode                | What you get                                                      | contents | checks | pull-requests |
| ------------------- | ----------------------------------------------------------------- | -------- | ------ | ------------- |
| `comment` (default) | One comment on the pull request, updated on each push             | read     | none   | write         |
| `check`             | A check run named `CodePlumb`, with an annotation on each finding | read     | write  | read          |
| `both`              | The comment and the check run                                     | read     | write  | write         |

The workflows for [`check`](https://github.com/jbknick/codeplumb/blob/main/action/examples/check.yml) and [`both`](https://github.com/jbknick/codeplumb/blob/main/action/examples/both.yml) differ from the one above in `mode:` and `permissions:`. For `check`:

```yaml
permissions:
  contents: read
  checks: write
  pull-requests: read
steps:
  - uses: jbknick/codeplumb-action@v1
    with:
      mode: check
```

## What fails the job

In every mode, the job fails only on a finding of a check set to `block` in the base commit's `.codeplumb/rules.json` (version 2). Everything else is a warning.

- A file whose language is below the precision bar keeps its finding as a warning, with the note `block not applied: <lang> edge precision <p> is below 0.97`.
- Policy, waivers, the baseline and `CODEOWNERS` are read from the base commit, so a pull request cannot loosen its own rules.
- A CodePlumb error never fails the job: the result is neutral and says the pull request was not checked.

Set a rule to block with `codeplumb rules mode cycles block` (or `duplicates`, `suppressions`, `crossings`, or a group's id) and commit `.codeplumb/rules.json`.

## Old findings and waivers

A check you set to `block` should fail a pull request only for what the pull request adds.

- `codeplumb baseline write` records today's cycles and duplicates in `.codeplumb/baseline.json`. Commit it. Findings in the base commit's baseline are counted as existing and never block.
- `codeplumb waive <key> --reason <text> [--days N]` adds one finding to `.codeplumb/waivers.json` for at most 90 days. The key is the `key` of the finding in `codeplumb check --json`.
- A waiver counts only from the base commit's `waivers.json`. A waiver added in a pull request shows as a `waiver added` warning and counts after that pull request is merged.
- The order is baseline first, then block. With `checks.cycles: block` and no baseline file at the base, every cycle that holds a changed file blocks. Run `codeplumb baseline write` and commit the file before you set `cycles` or `duplicates` to `block`.

## Rule changes need a lead

A pull request that changes a file under `.codeplumb/` needs an approving review, on its current head commit, from an owner of `.codeplumb/` in the base commit's `CODEOWNERS`, for example `/.codeplumb/ @lead-ana`. The pull request's author never counts. Where the base commit's rules block anything, a missing approval fails the job; otherwise it is a warning.

If an owner is a team, the workflow token cannot see who is in it, and the gate warns `cannot verify team owners; require code owner review in branch protection`. With a team-owned `.codeplumb/` the approval cannot be verified, so require review from code owners in branch protection. This changes nothing for waivers, which count only after merge.

## Make it required

In your branch protection rule:

- Require the job's status check, `codeplumb` in the examples, in any mode, or the `CodePlumb` check run with `mode: check` or `both`.
- Require review from code owners.

The job runs again when a review is submitted or dismissed; GitHub uses the newest run of the codeplumb job for the head commit.

## Security

- The Action never asks for `contents: write`, and nothing it does pushes, tags, labels, merges or edits a workflow.
- The default comment mode needs `pull-requests: write`. `mode: check` is the least-privilege setup.
- Nothing leaves the runner unless you set the `team-server`, `team-org` and `team-token` inputs.
- It fails open: a CodePlumb error never fails the job.

Read the [security brief](https://github.com/jbknick/codeplumb/blob/main/action/SECURITY-BRIEF.md) for what it runs, reads and writes.

## Inputs

Every input, its default and what it does are in the [Action reference](https://github.com/jbknick/codeplumb/blob/main/action/README.md#inputs-and-outputs). No input is required.

## Pinning

`v1` moves with each v1 release. Pin `v1.x.y` or a commit SHA to stop it moving. Set `version` and `sha256` together to install another CodePlumb release.
