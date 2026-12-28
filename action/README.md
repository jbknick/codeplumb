# CodePlumb pull request comment

Also on GitHub Marketplace as CodePlumb Architecture Gate ([jbknick/codeplumb-action](https://github.com/jbknick/codeplumb-action)).

A GitHub Action for your repository. On each pull request it posts one comment with the risk, the symbols the pull request changes, what uses them, the boundaries it crosses, the duplicates it adds, and the other open pull requests that change the same files. Each push updates the same comment. No model calls and no account.

## Contents

- [Add it](#add-it)
- [Modes](#modes)
- [Permissions](#permissions)
- [Inputs and outputs](#inputs-and-outputs)
- [How it works](#how-it-works)
- [Overlap with open pull requests](#overlap-with-open-pull-requests)
- [Possible causes of a bug fix](#possible-causes-of-a-bug-fix)
- [Uploading to a team server](#uploading-to-a-team-server)
- [Landing order check](#landing-order-check)
- [Approving changes to `.codeplumb/`](#approving-changes-to-codeplumb)
- [Making boundaries a required check](#making-boundaries-a-required-check)
- [Forks](#forks)

## Add it

Create `.github/workflows/codeplumb.yml`:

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
          fetch-depth: 0 # the review needs base and head in history
          ref: ${{ github.event.pull_request.head.sha }}
      - uses: jbknick/codeplumb-action@v1
```

`@v1` installs the CodePlumb release it was built for. To pin another release, use `jbknick/codeplumb/action@v<version>` with `version` and `sha256` from that release (the checksum is in `codeplumb-<version>.tgz.sha256`).

To pin the Action itself so a tag can never move under you, use the full 40-character commit SHA of the release tag's commit on the Action's repository instead of a tag:

```yaml
- uses: jbknick/codeplumb-action@<full-40-character-sha> # v1.x.y
```

The `pull_request_review` trigger re-runs the gate when a review is submitted or dismissed, so a code owner's approval turns a failed check green without a new push (see [Approving changes to `.codeplumb/`](#approving-changes-to-codeplumb)).

Those permissions (`contents: read` and `pull-requests: write`) are all the default `comment` mode needs. The Action never asks for `contents: write`.

Don't add `actions/setup-node`. The Action sets up Node 26 itself.

## Modes

The gate runs in every mode; the mode only picks where results show. Whatever the mode, the job fails only on a rule your base commit's `rules.json` sets to `block`.

- `comment` (the default): one comment on the pull request, with a `### Gate` section. Example: [`examples/comment.yml`](examples/comment.yml).
- `check`: a check run named `CodePlumb` with an annotation on each new finding, and no comment. Example: [`examples/check.yml`](examples/check.yml).
- `both`: the comment and the check run. Example: [`examples/both.yml`](examples/both.yml).

The default comment mode needs pull-requests: write. mode: check is the least-privilege setup: contents: read, checks: write, pull-requests: read.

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

The job that runs with `landing-order: block` is not a mode: it needs `contents: read`, `checks: write` and `pull-requests: read` (see [Landing order check](#landing-order-check)).

Use the default `github.token`. If you pass a personal token, the Action warns, because a personal token can usually write code. When GitHub refuses a call, the log says which permission to add to the job. The GitHub token reaches only one process the Action starts: the `git fetch` of the [overlap section](#overlap-with-open-pull-requests), from the repository's own address (`GITHUB_SERVER_URL`), through its environment.

## Inputs and outputs

| Input                 | Default        | What it does                                                                                                                                                                                                                         |
| --------------------- | -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `version`             | required       | CodePlumb release to install                                                                                                                                                                                                         |
| `sha256`              | required       | Checksum of `codeplumb-<version>.tgz`. The install stops on any mismatch                                                                                                                                                             |
| `github-token`        | `github.token` | Token for the comment and the check run. Keep the default                                                                                                                                                                            |
| `embed`               | `false`        | `true` also finds rewritten copies with embeddings. Slow on large repos                                                                                                                                                              |
| `precise`             | `off`          | `on` starts the runner's precise indexers; Java, .NET, Rust and Clojure run code from the repository, so only for people you trust (not forks)                                                                                       |
| `base`, `head`        | the PR's       | Range to review. Check out `head`, because the duplicate check reads `HEAD`                                                                                                                                                          |
| `mode`                | `comment`      | `comment` puts a Gate section in the comment. `check` creates a `CodePlumb` check run with an annotation on each new finding and posts no comment. `both` does both                                                                  |
| `team-server`         | empty          | Team server URL. With `team-org` and `team-token`, turns on uploads                                                                                                                                                                  |
| `team-org`            | empty          | Organization slug on the team server                                                                                                                                                                                                 |
| `team-token`          | empty          | The team's CI token. Store it as a secret                                                                                                                                                                                            |
| `team-branches`       | `off`          | `push` also uploads pushed branches that have no pull request                                                                                                                                                                        |
| `team-rule-uses`      | `off`          | `on` sends each forbid rule's id and use counts with the default branch upload ([below](#rule-uses))                                                                                                                                 |
| `team-boundary-check` | `auto`         | `auto` lets the server's boundary mode decide whether a crossing fails the job. `off` keeps it a warning                                                                                                                             |
| `team-hint`           | `on`           | `off` removes the CodePlumb Team line under the overlap section. Any other value counts as `on`                                                                                                                                      |
| `origin`              | `auto`         | `auto` adds the [possible causes section](#possible-causes-of-a-bug-fix) to the comment of a pull request that looks like a bug fix. `off` leaves it out. Any other value fails the job, as an unknown `mode` does                   |
| `origin-bug-labels`   | `bug`          | The label names that count as a bug label for the section above, separated by commas or line breaks, matched whole in any case. It replaces the default; an empty value counts as `bug`                                              |
| `landing-order`       | `warn`         | With the team inputs, `warn` says which colliding change should land first and adds a warning annotation. `off` does neither. `block` only updates the [landing order check](#landing-order-check). Any other value counts as `warn` |

Outputs: `comment` (`created`, `updated` or `summary`), `comment-url`, `boundary-check` (`passed` or `failed` when the repo's boundary mode is `check`), `check-run-url` (the check run's link, empty when none was created and always empty in `comment`), and `gate-conclusion` (`success`, `failure` or `neutral`, in every mode).

The gate also reports sources it did not analyze, as `codeplumb/unchecked`:

- a changed source file that is marked as generated (`@generated` or `DO NOT EDIT` in its first lines), reads as minified (a line of 2,000 characters in its first 4 KB), is over 1 MB, or is a symbolic link or under one;
- a new file with a minified name (`*.min.*`);
- a glob in `.codeplumb/ignore.json` that the base commit's list does not have and that covers a source file, changed or not.

It does not report files left out by the built-in or user excludes, by a language's skip paths (such as `storybook-static/`) or for a sensitive name, a link that was already a link at the base and now points elsewhere, a file replaced by a submodule, nor what else the base already had: an ignore glob that was there, or a file that was already generated, minified, over 1 MB or a link. Which files are ignored comes from the base commit's `ignore.json`, and a change to the list is also a `codeplumb/policy` warning. An `unchecked` finding blocks when the base `rules.json` sets crossings, cycles, duplicates or suppressions to `block`, or has a group with `mode: block` while crossings are not `off`, and is a warning otherwise.

In every mode the job fails when `codeplumb check` reports a blocking finding, so the job can be a required status check. The rules come from the base commit, never from the pull request's own `rules.json`. Warnings never fail it. A waiver counts only after the pull request that adds it is merged. A change to `.codeplumb/` also needs a code owner's approval (see [Approving changes to `.codeplumb/`](#approving-changes-to-codeplumb)). If CodePlumb itself fails, the gate is `neutral`, the job stays green and the comment (or the check run, which is `neutral`) says the pull request was not checked.

With `mode: check` the result shows as one check run named `CodePlumb` on the pull request's head commit, with each new finding as an annotation on its file and line (the first 200, errors first) and a summary. No comment is posted, so the workflow needs `contents: read`, `checks: write` and `pull-requests: read` instead of the default's `pull-requests: write`. In `mode: check` no collisions are computed or uploaded. If no check run can be made (a pull request from a fork, or a token without `checks: write`), the findings go to the job log and the job summary, and the job result does not change.

## How it works

1. Installs the release tarball by tag and checksum with `npm ci`. Nothing else is downloaded.
2. Indexes the checkout. Plan for about a minute per 1,000 files.
3. Runs `codeplumb check` against the base commit's rules and fails the job on a blocking finding. The result is a `### Gate` section in the comment, with each blocking finding.
4. Runs `codeplumb review` and `codeplumb duplicates` and builds a summary under GitHub's comment size limit.
5. For a pull request that looks like a bug fix, adds the [possible causes section](#possible-causes-of-a-bug-fix).
6. Updates its earlier comment, found by the marker `<!-- codeplumb:pr-comment -->`, or creates one.

Without a committed `.codeplumb/recipe.json`, the comment says the blast radius is structural only: it follows imports, calls and renders, but not routes, endpoints or tables. The note also shows when no rule of the recipe is approved.

With a recipe, the Action runs `codeplumb recipe drift --base <base> --head <head> --json` and reads the recipe and lock of both commits with `git show`. A `### Recipe` section appears when a rule is unapproved or stale, a site is not covered by any rule, or a rule changed between the commits. It shows the state (`approved`, `stale` or `unapproved`), the counts, whether the head lock verifies (the same deterministic drift check, never a model), and at most 5 rule ids or `path:line` sites per list with the total. Only ids, paths and counts appear, all inside code spans. The section never fails the job; if the drift command cannot run, the section is built from the files alone and says the lock could not be checked.

The Action fails open. If the install, index or review fails, the step logs a warning, exits 0, and the comment says what went wrong. A checksum mismatch logs an error and the tarball is never run.

## Overlap with open pull requests

The comment lists the other open pull requests against the same base branch that change the same files. It needs no account and no team server.

```
### Overlap with open pull requests (2)

- #412 changes `packages/core/src/base.ts`, which this pull request also changes
- #418 changes `a.ts`, `b.ts`, `c.ts` and 2 more files that this pull request also changes
```

It reads the 20 most recently updated open pull requests and shows at most 10, with at most 3 paths each. Lockfiles, `CHANGELOG` files, paths matched by `.codeplumb/ignore.json`, and pull requests by Dependabot or Renovate are left out. A rename counts under both names.

The files come from one `git fetch`. On a shallow checkout, or when the fetch fails, they come from the GitHub API, which reads up to 100 files per pull request and cannot leave out stacked pull requests. No section appears when nothing overlaps, for a pull request from a fork, or in `mode: check`.

When the team server answers about collisions, the section is unchanged, because collisions cover indexed source code only. A pull request can be in both sections: the overlap line names the shared files, and the [collisions section](#collisions-with-open-changes) the shared code. It never fails the job, and it stops after 20 seconds. It is not updated when another pull request closes; the next run corrects it.

Under the section, one line describes CodePlumb Team with a link. It is not shown when the three team inputs are set, for a pull request from a fork, or in `mode: check`. Set `team-hint: off` to remove it. It is the first line dropped when the comment is too long.

## Possible causes of a bug fix

When a pull request looks like a bug fix, the comment gains one collapsed section, **Possible causes of this bug**: the two likely causes and the next three possible ones, each with the earlier pull request that changed the code, when it was merged, and the evidence behind it (how much of the fixed lines it last wrote, or of the lines around the fix when the fix only adds code, and how it touched the fixed code). They are leads to check, not verdicts. The report has no author field; titles come from history: the owner and branch names of the usual merge and revert subjects are left out, and any other title is shown as written. It needs no model, no account and no team server, and it makes no network call except the one GitHub lookup below.

A pull request counts as a fix when its title starts with `fix:` (also `fix(scope):` and `fix!:`, in any case), when it has a bug label, or when an issue it closes has one. The bug label is `bug`, in any case; a repository that uses other names sets `origin-bug-labels`, for example `bug, type: bug, kind/bug`. The section says which of those it found. To read the labels and the closing issues (at most 10), the Action makes one read-only GraphQL call with the workflow token; a token that cannot read issues loses only the closing issues. A pull request that is not a fix costs that one call, adds nothing to the comment and leaves it exactly as it was.

The section reads the git history of the checkout, so the checkout step needs `fetch-depth: 0`, as the example above has. On a shallow checkout the section is a one-line note that says so instead of a wrong answer. On the default `pull_request` checkout, which is a merge of the pull request into its base, the Action tells the CLI so (`--head-is-checkout`).

It runs `codeplumb origin` once per run with the history phase bounded to 60 seconds and the whole command to 2 minutes (its two git checks first, 10 seconds each). It never fails the job and never changes the Action's outputs: when anything goes wrong (the lookup, a time limit, the CLI), the section is left out and the log has one warning line, `Possible causes of the bug are not shown: <reason>`. The pull request's title and the earlier pull requests' titles are text from other people, so they are shown cleaned and escaped, cut to 80 characters, and never mention anyone or turn into a reference or a link. If the CLI had to skip some history lookups, the section says the list may be incomplete. Set `origin: off` to leave the section out and skip the lookup.

The CLI's report is left in `$RUNNER_TEMP/codeplumb-origin.json` for later steps of the same job. It holds names, paths, numbers, commit hashes and pull request titles, never source code.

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

When a pull request looks like a bug fix and the [possible causes section](#possible-causes-of-a-bug-fix) found its report, the same step also uploads that report right after the change set, so your team can look back over its fixes. It sends the report the comment step already made (no second run of `codeplumb origin`), without an explanation, only when the change set upload succeeded, and never from a fork. It adds one log line, `bug-origin report uploaded (PR #n)` or a warning `bug-origin report not uploaded: <reason>` (for example when the server is too old to take it), gives up after 60 seconds, and never fails the job or changes its outputs. `origin: off` turns it off too. It happens on opened, synchronize and reopened, so a pull request that becomes a fix through a later label uploads on its next push. What is in the report is listed in [What is uploaded](../docs/TEAM.md#bug-origin-report-only-for-a-fix-pull-request-with-codeplumb-origin---upload-or-the-actions-upload-step).

A pull request's change set also carries the gate's counts for the run, as one `q` record: the month and, per check (crossings, cycles, duplicates, suppressions, imports), group id and outcome (`caught`, `blocked`, `waived`, `existing`), a number. The Action builds it from the gate's report on the runner, so no path, symbol name or login is in it, and only a server that knows the record is sent it. It follows the team upload above and has no switch of its own; a missing report just means no counts. See [Drift counts](../docs/TEAM.md#drift-counts-off-by-default).

A complete workflow, [`examples/team.yml`](examples/team.yml):

```yaml
# For jbknick/codeplumb-action@v1 from GitHub Marketplace. From jbknick/codeplumb directly, use jbknick/codeplumb/action@v<version> with version and sha256.
name: codeplumb
on:
  push:
    branches: [main] # change main if your default branch has another name
  pull_request:
    types: [opened, synchronize, reopened, closed]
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
          ref: ${{ github.event.pull_request.head.sha || github.sha }}
      - uses: jbknick/codeplumb-action@v1
        with:
          team-server: ${{ secrets.CODEPLUMB_SERVER }}
          team-org: ${{ secrets.CODEPLUMB_ORG }}
          team-token: ${{ secrets.CODEPLUMB_TOKEN }}
```

The `push` trigger is what uploads the default branch. For `team-branches: push`, drop the `branches` filter and add `delete:`. If only one or two of the three team inputs are set, the job warns and names the empty ones, then goes on. A pull request from a fork gets no warning.

With team inputs set, the comment also gets:

- A `Team boundaries` section listing places where changed code uses a group its team group doesn't allow.
- A [`Collisions with open changes`](#collisions-with-open-changes) section.
- [Callers in other repositories](#callers-in-other-repositories) and `Endpoints changed in other repositories` sections, when the server speaks protocol 7 and another repository matches.

The comment also keeps the [overlap section](#overlap-with-open-pull-requests) (without the CodePlumb Team line). A pull request can be in both sections. If the server can't be reached, the two team sections are left out, and the job stays green.

### Rule uses

With `team-rule-uses: on`, the upload of the default branch also says how many uses each forbid rule of `.codeplumb/rules.json` still has, so your team server can chart a migration. It sends each rule's id and two numbers (matches, and files with a match), never its message, pattern or any code. **The rule ids are text your team wrote, and they are sent as written.** It is off by default, needs the three team inputs and a forbid rule, and changes nothing about pull request or branch uploads. It needs a `version` whose release has the input: an older release ignores it. See [Rule uses](../docs/TEAM.md#rule-uses-off-by-default-since-protocol-8).

### Collisions with open changes

The section names the open pull requests, branches and agent sessions that collide with this pull request, the code they share and which change should land first:

```
### Collisions with open changes (3)

- **#412** changes the same code: `slugify`. Land #412 first (less code depends on it).
- branch `feat/checkout` is linked to this pull request through `parsePrice`. Land `feat/checkout` first (this pull request depends on it).
- **#430** is linked to this pull request at a distance: `renderCart`.

<sub>Landing order is advice for each pair.</sub>
```

It shows at most 10 changes, with at most 3 shared names each. Your own other changes are listed too, marked `(yours)`; an agent session is named by its owner, and no titles are shown. Everyone who can read the pull request sees the branch names, the session owners and the names of the shared code. When the team server has deep collisions off for the repository, only changes to the same code are listed, with no landing order.

When another person's change should land first, the job also prints one warning annotation (`CodePlumb landing order`) with pull request numbers and counts only. It never fails the job and needs no extra permission. Set `landing-order: off` to leave out the advice and the annotation.

### Callers in other repositories

When the team server shares this repository's endpoints with other repositories of your organization (an owner turns sharing on, one direction at a time), the comment names the repositories that call what this pull request serves, and the repositories that serve, and are changing, what it calls. The Action sends one request of at most 200 methods and path shapes (`GET /users/{}`), never a host, a file or code. It runs only with the three team inputs set and never for a pull request from a fork.

For a **private** repository the section names repositories and pull requests:

```
### Callers in other repositories (3)

- `GET /sessions/{}` is removed here and is called by `acme/web`.
- `GET /users/{}` is called by `acme/web`. `acme/web#77` also changes that call.
- `GET /users/{}` is called by `acme/mobile`.

### Endpoints changed in other repositories (1)

- `GET /users/{}` is served by `acme/api`. `acme/api#31` changes it.
```

A route this pull request removes, or whose path or method it changes, is listed first as `is removed here and is called by` (the caller is another repository that calls it on its `main` or in an open pull request). It is found by reading the files the pull request modifies or deletes at the merge base, so it is left out when that cannot be done reliably (a file that does not parse, or too many routes), and a route removed from a renamed file is not reported. The check runs inside the 180 seconds the lookup has, after the pull request's index, for at most 60 seconds. If there is not enough time left, or the pull request modifies or deletes more than 2,000 files, the check is skipped and the section lists the changed routes only, followed by `Removed routes were not checked on this run: the check took too long.` or `...: this pull request changes too many files.` With no other line, that note is printed alone only when a route may have been removed (an indexed source file is deleted, or a modified file serves a route); a modified file that no longer serves any route and was not deleted is still missed. There is no input to change these limits. The step does not fail.

For a **public** or `internal` repository, or when the event does not say the repository is private, it shows counts only, never a name or a number (`` `GET /users/{}` is called from 2 other repositories. ``), because everyone who can read the comment is not on your team. A match that rests on a call whose base URL was not read is worded `may be called by`, `may be served by` or `may be changed by`. Each section shows at most 10 lines, then `and <n> more`, and is the first to go (after the notes) when the comment is too long. Names from the server are shown as code and never as links. No match gives no section, and no "all clear" line. Set `CODEPLUMB_CROSS_REPO: off` (or `false`, `no`, `n`, `0`, `disable`, `disabled`, `none`) in the step's `env:` to turn the lookup off (no request is made). A re-run of an old workflow run uses its old event payload, and a comment written while a repository was private stays, with its edit history, if the repository is later made public. A lookup that fails leaves the section out, logs one plain line without the token and never fails the job; one that is stopped at its time limit says `The cross-repo lookup did not finish on this run.` under `Callers in other repositories`, in a public repository too. See [Callers in other repositories](../docs/TEAM.md#callers-in-other-repositories).

## Landing order check

A team can stop a pull request from merging until the one that should land first has closed. A check run named `CodePlumb landing order` is red while the pull request waits. It waits for another open pull request when both change the same code, the other should land first and another person owns it. Branches, agent sessions, your own pull requests and code that only depends on a change never block.

Add a second job after the job that uploads, as in [`examples/landing-order.yml`](examples/landing-order.yml) (the [team workflow](#uploading-to-a-team-server) plus this job). Also add `ready_for_review` and `converted_to_draft` to its `pull_request` types:

```yaml
jobs:
  landing-order:
    needs: codeplumb
    if: ${{ always() && github.event_name == 'pull_request' && github.event.pull_request.head.repo.full_name == github.repository && github.actor != 'dependabot[bot]' }}
    runs-on: ubuntu-latest
    timeout-minutes: 10
    concurrency:
      group: codeplumb-landing-order
      cancel-in-progress: false
    permissions:
      contents: read
      checks: write
      pull-requests: read
    steps:
      - uses: actions/checkout@v7
      - uses: jbknick/codeplumb-action@v1
        with:
          landing-order: block
          team-server: ${{ secrets.CODEPLUMB_SERVER }}
          team-org: ${{ secrets.CODEPLUMB_ORG }}
          team-token: ${{ secrets.CODEPLUMB_TOKEN }}
```

With `landing-order: block` the Action installs CodePlumb and only updates these check runs: it does not index, gate, comment or upload. Every run gives the current head commit of each open pull request (up to 1,000) a check, recomputed from the team server and GitHub. A check run belongs to a commit, so pull requests on the same commit share the check, which shows the strictest of their results: red, then green, then `neutral`. It is `neutral` when it cannot be judged: the server cannot be reached or does not offer the landing order, it has no change set for the pull request, the pull request is from a fork, or the run could not check (a failed install, an empty team input or an unreadable list, which make only its own check `neutral`). A draft, a pull request on another base branch, or one with the same head commit blocks nothing. Keep the `concurrency` group, so two runs never write at once, and keep the job's `if`, so only a run that can write enters the group: then a run it replaces shows as canceled and nothing is lost.

- The check blocks merging only when branch protection requires it. Require the check run `CodePlumb landing order`, not the `landing-order` job, which shows as canceled when a newer run replaces it.
- A repository admin can bypass it.
- To stop using it, remove the requirement **before** you remove the job: a required check that is never created stays pending.
- `neutral` counts as passed, so a team server outage does not block merging. A new pull request can show `neutral` until its first upload and landing order job finish.
- The comment is written only by its own pull request's runs, so it can be older than the check, which is the current answer.
- Any job with `checks: write` can post a check run named `CodePlumb landing order` on the same commit. GitHub then shows the newest one, so a red result can be hidden until the next landing order run. Give `checks: write` only to jobs that need it.
- GitHub may start no run for `ready_for_review` on a pull request with a merge conflict (seen once), as it does for `closed`. Waiting pull requests then keep an old result: re-run the `landing-order` job.
- If a pull request with a merge conflict closes, GitHub starts no run: re-run the `landing-order` job of the latest workflow run. Closing or merging with `GITHUB_TOKEN` (a stale bot, an auto-merge workflow) also starts no run, so waiting pull requests stay red until the next one: re-run the job then too.
- After a push, a check can briefly show the result of the previous upload.
- A pull request that was retargeted is compared with its new base only after its next push.
- A run makes about one request per open head commit, and `GITHUB_TOKEN` has 1,000 an hour per repository, shared with other workflows. A busy repository with more than about 100 open pull requests should pass a GitHub App token as `github-token`.

A check can still stay pending, or keep an old result, in these cases:

- A check run could not be written.
- GitHub's rate limit was reached: the step stops with a warning, and the checks not reached keep their last state until the next run.
- A head from a fork or from Dependabot has no check until the next run of another pull request.
- The job failed before CodePlumb could run, was canceled or reached its 10 minutes.
- A run that cannot check (a failed install, an empty team input or an unreadable list) makes its own head commit's check `neutral` on purpose. This also applies to the other pull requests on that commit, until the next run.
- More than 1,000 pull requests are open, or more than 20 blockers had to be read one by one.
- Two people each open one branch into two base branches and both change the same code: the two checks can wait for each other. Close one of those pull requests, or make a draft of one that a check says it is waiting for.

The job never fails because of CodePlumb. When GitHub refuses a call, the log names the permission to add.

## Approving changes to `.codeplumb/`

A pull request that changes any file under `.codeplumb/` (the rules, waivers and baseline) passes the gate only with an approving review, on its current head commit, from a user who owns `.codeplumb/` in the base commit's `CODEOWNERS`. The Action reads `.github/CODEOWNERS`, `CODEOWNERS` or `docs/CODEOWNERS` (the first that exists) from the base commit, never from the pull request, so a pull request cannot make itself an owner. For example:

```
/.codeplumb/ @lead-ana
```

- The pull request's author never counts. An approval on an earlier commit, a dismissed approval, and an approval followed by a request for changes do not count either.
- Where the base commit's `rules.json` blocks anything (version 2, with a check or group set to `block`), a missing approval fails the job. Otherwise it is a warning, like every other finding.
- A waiver counts only after the pull request that adds it is merged: only the base commit's `waivers.json` counts. An approval never changes that. A waiver added in the pull request is reported as a warning, `waiver added`, and takes effect once the pull request is merged.
- The workflow token cannot see who is in a team, so an owner that is a team (`@org/team`) or an email gives the warning `cannot verify team owners; require code owner review in branch protection`. Turn on "Require review from Code Owners" in the branch protection rule to enforce a team's review.
- A path with no owner in a `CODEOWNERS` file gives a warning that names the line to add.
- If the base commit has no `CODEOWNERS` file at all (none of the three places), approval cannot be established, so the change counts as unapproved, like a missing approval: it fails the job where the base commit's `rules.json` blocks anything, and is a warning otherwise. The message says no `CODEOWNERS` file exists and names the line to add, such as `/.codeplumb/ @<lead>`. No review can satisfy it until a `CODEOWNERS` file is merged, and it does not depend on the reviews being readable. A `CODEOWNERS` file over 3 MB is not read and gets the same outcome, with a message that says the file is over 3 MB and was not read. If git cannot look up the file for another reason, the approval check does not run, the log says so, and the job does not fail.
- If the reviews cannot be read (the token lacks `pull-requests: read`, or GitHub is down), the job does not fail and the log says the approval check did not run.

The result shows as an `### Approval` line in the check run's summary and in the comment's `### Gate` section. Reading reviews needs `pull-requests: read`, which every mode already grants.

## Making boundaries a required check

Blocking comes from the rules file: set `checks.crossings` to `block`, or a group's `mode` to `block` (`codeplumb rules mode <check or group id> block`), commit `.codeplumb/rules.json`, and the job fails when a pull request adds a crossing out of that group. The base commit's rules decide, so a pull request cannot loosen them.

A team can also set a repo's boundary mode to `check` on its server. That still works as before: the job then fails when a pull request crosses a team boundary, after the comment is posted. The job summary lists the crossings. Such a required team boundary also makes a not-checked file (`codeplumb/unchecked`) block. With `team-boundary-check: off`, the team boundary does not make a not-checked file block.

Apart from the gate and that boundary mode, nothing else fails the job: not duplicates, not scope notes, not an unreachable server. To require it, run the Action as its own job and add that job under "Require status checks to pass" in your branch rules. See the [team docs](../docs/TEAM.md#gate-pull-requests-in-ci) for baselines, waivers and approval.

Local hooks never block the user; the turn-end check may send the agent back up to 2 times per turn. On a repo set to `check`, the agent's note ends with `Required check in CI.`

## Forks

A pull request from a fork gets a read-only token, so the Action writes the comment to the job summary instead and finishes green. Use `pull_request` (and `pull_request_review`), not `pull_request_target`, which would give fork code your secrets.

To test a tarball hosted elsewhere, set `CODEPLUMB_RELEASE_BASE` in the workflow's `env` to the folder URL that holds the tarball and its `.sha256`.
