# CodePlumb pull request comment

A GitHub Action for your repository. On each pull request it posts one comment with the risk, the symbols the pull request changes, what uses them, the boundaries it crosses, and the duplicates it adds. Each push updates the same comment. No model calls and no account.

## Contents

- [Add it](#add-it)
- [Permissions](#permissions)
- [Inputs and outputs](#inputs-and-outputs)
- [How it works](#how-it-works)
- [Uploading to a team server](#uploading-to-a-team-server)
- [Making boundaries a required check](#making-boundaries-a-required-check)
- [Forks](#forks)

## Add it

Create `.github/workflows/codeplumb.yml`. Take `version` and `sha256` from a CodePlumb release (the checksum is in `codeplumb-<version>.tgz.sha256`):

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
          fetch-depth: 0 # the review needs base and head in history
          ref: ${{ github.event.pull_request.head.sha }}
      - uses: jbknick/codeplumb/action@v<version>
        with:
          version: "<version>"
          sha256: "<checksum>"
```

Those permissions (`contents: read` and `pull-requests: write`) are all the default `comment` mode needs. The Action never asks for `contents: write`.

Don't add `actions/setup-node`. The Action sets up Node 26 itself.

## Permissions

Each mode needs a fixed set of permissions for the job's token, and none of them is write access to code.

| Mode                | contents | checks | pull-requests |
| ------------------- | -------- | ------ | ------------- |
| `comment` (default) | read     | none   | write         |
| `check`             | read     | write  | read          |
| `both`              | read     | write  | write         |

The default comment mode needs pull-requests: write. mode: check is the least-privilege setup: contents: read, checks: write, pull-requests: read.

The Action never asks for `contents: write`, and nothing it does pushes, tags, labels, merges or edits a workflow. It makes only the GitHub calls listed for the mode in `action/src/permissions.ts`, a test checks that, and the [security brief](SECURITY-BRIEF.md) explains it on one page.

`comment`, the default:

```yaml
permissions:
  contents: read
  pull-requests: write
```

`check`:

```yaml
permissions:
  contents: read
  checks: write
  pull-requests: read
```

`both`:

```yaml
permissions:
  contents: read
  checks: write
  pull-requests: write
```

Use the default `github.token`. If you pass a personal token, the Action warns, because a personal token can usually write code. When GitHub refuses a call, the log says which permission to add to the job. The GitHub token is never passed to a process the Action starts.

## Inputs and outputs

| Input                 | Default        | What it does                                                                                                                                                        |
| --------------------- | -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `version`             | required       | CodePlumb release to install                                                                                                                                        |
| `sha256`              | required       | Checksum of `codeplumb-<version>.tgz`. The install stops on any mismatch                                                                                            |
| `github-token`        | `github.token` | Token for the comment and the check run. Keep the default                                                                                                           |
| `embed`               | `false`        | `true` also finds rewritten copies with embeddings. Slow on large repos                                                                                             |
| `base`, `head`        | the PR's       | Range to review. Check out `head`, because the duplicate check reads `HEAD`                                                                                         |
| `mode`                | `comment`      | `comment` puts a Gate section in the comment. `check` creates a `CodePlumb` check run with an annotation on each new finding and posts no comment. `both` does both |
| `team-server`         | empty          | Team server URL. With `team-org` and `team-token`, turns on uploads                                                                                                 |
| `team-org`            | empty          | Organization slug on the team server                                                                                                                                |
| `team-token`          | empty          | The team's CI token. Store it as a secret                                                                                                                           |
| `team-branches`       | `off`          | `push` also uploads pushed branches that have no pull request                                                                                                       |
| `team-boundary-check` | `auto`         | `auto` lets the server's boundary mode decide whether a crossing fails the job. `off` keeps it a warning                                                            |

Outputs: `comment` (`created`, `updated` or `summary`), `comment-url`, `boundary-check` (`passed` or `failed` when the repo's boundary mode is `check`), `check-run-url` (the check run's link, empty when none was created and always empty in `comment`), and `gate-conclusion` (`success`, `failure` or `neutral`, in every mode).

In every mode the job fails when `codeplumb check` reports a blocking finding, so the job can be a required status check. The rules come from the base commit, never from the pull request's own `rules.json`. Warnings never fail it. A waiver counts only after the pull request that adds it is merged. If CodePlumb itself fails, the gate is `neutral`, the job stays green and the comment (or the check run, which is `neutral`) says the pull request was not checked.

With `mode: check` the result shows as one check run named `CodePlumb` on the pull request's head commit, with each new finding as an annotation on its file and line (the first 200, errors first) and a summary. No comment is posted, so the workflow needs `contents: read`, `checks: write` and `pull-requests: read` instead of the default's `pull-requests: write`. In `mode: check` no collisions are computed or uploaded. If no check run can be made (a pull request from a fork, or a token without `checks: write`), the findings go to the job log and the job summary, and the job result does not change.

## How it works

1. Installs the release tarball by tag and checksum with `npm ci`. Nothing else is downloaded.
2. Indexes the checkout. Plan for about a minute per 1,000 files.
3. Runs `codeplumb check` against the base commit's rules and fails the job on a blocking finding. The result is a `### Gate` section in the comment, with each blocking finding.
4. Runs `codeplumb review` and `codeplumb duplicates` and builds a summary under GitHub's comment size limit.
5. Updates its earlier comment, found by the marker `<!-- codeplumb:pr-comment -->`, or creates one.

Without a committed `.codeplumb/recipe.json`, the comment says the blast radius is structural only: it follows imports, calls and renders, but not routes, endpoints or tables. The note also shows when no rule of the recipe is approved.

With a recipe, the Action runs `codeplumb recipe drift --base <base> --head <head> --json` and reads the recipe and lock of both commits with `git show`. A `### Recipe` section appears when a rule is unapproved or stale, a site is not covered by any rule, or a rule changed between the commits. It shows the state (`approved`, `stale` or `unapproved`), the counts, whether the head lock verifies (the same deterministic drift check, never a model), and at most 5 rule ids or `path:line` sites per list with the total. Only ids, paths and counts appear, all inside code spans. The section never fails the job; if the drift command cannot run, the section is built from the files alone and says the lock could not be checked.

The Action fails open. If the install, index or review fails, the step logs a warning, exits 0, and the comment says what went wrong. A checksum mismatch logs an error and the tarball is never run.

## Uploading to a team server

Uploads are off unless `team-server`, `team-org` and `team-token` are all set. No source code leaves the runner; see [Privacy](../README.md#privacy) for what is sent.

| Event                                       | What happens                                                |
| ------------------------------------------- | ----------------------------------------------------------- |
| Push to the default branch                  | Uploads that branch's graph                                 |
| Push to another branch                      | Skipped, unless `team-branches: push`                       |
| Branch deleted                              | With `team-branches: push`, closes that branch's change set |
| Pull request opened, synchronized, reopened | Uploads its change set                                      |
| Pull request closed                         | Tells the server it closed and whether it merged            |
| Pull request from a fork                    | Nothing sent                                                |

A failed upload logs one warning and never fails the job.

A pull request's change set also carries the gate's counts for the run, as one `q` record: the month and, per check (crossings, cycles, duplicates, suppressions, imports), group id and outcome (`caught`, `blocked`, `waived`, `existing`), a number. The Action builds it from the gate's report on the runner, so no path, symbol name or login is in it, and only a server that knows the record is sent it. It follows the team upload above and has no switch of its own; a missing report just means no counts. See [Drift counts](../docs/TEAM.md#drift-counts-off-by-default).

```yaml
on:
  push:
    branches: [main] # drop the filter and add `delete:` for team-branches: push
  pull_request:
    types: [opened, synchronize, reopened, closed]
# ...
      - uses: jbknick/codeplumb/action@v<version>
        with:
          version: "<version>"
          sha256: "<checksum>"
          team-server: ${{ secrets.CODEPLUMB_SERVER }}
          team-org: ${{ secrets.CODEPLUMB_ORG }}
          team-token: ${{ secrets.CODEPLUMB_TOKEN }}
```

For pushes, check out with `ref: ${{ github.event.pull_request.head.sha || github.sha }}` and `fetch-depth: 0`.

With team inputs set, the comment also gets:

- A `Team boundaries` section listing places where changed code uses a group its team group doesn't allow.
- One line counting other open changes that touch the same code, with the command to list them (`codeplumb changes pr:<n>`). It names no people or branches.

If the server can't be reached, both are left out and the job stays green.

## Making boundaries a required check

A team can set a repo's boundary mode to `check` on its server. The job then fails when a pull request crosses a team boundary, after the comment is posted. The job summary lists the crossings.

Apart from the gate (a rule your base commit's `rules.json` sets to `block`), nothing else fails the job: not duplicates, not scope notes, not an unreachable server. To require it, run the Action as its own job and add that job under "Require status checks to pass" in your branch rules. Set `team-boundary-check: off` to keep one workflow on warnings.

Local hooks never block the user; the turn-end check may send the agent back up to 2 times per turn. On a repo set to `check`, the agent's note ends with `Required check in CI.`

## Forks

A pull request from a fork gets a read-only token, so the Action writes the comment to the job summary instead and finishes green. Use `pull_request`, not `pull_request_target`, which would give fork code your secrets.

To test a tarball hosted elsewhere, set `CODEPLUMB_RELEASE_BASE` in the workflow's `env` to the folder URL that holds the tarball and its `.sha256`.
