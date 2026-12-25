# CodePlumb Architecture Gate

Catch the structural problems that slip through code review: copied code, import loops, and code reaching where it shouldn't. On every pull request this Action posts one plain-English comment about what the change really touches, and it can fail the check when a change breaks a rule your team chose.

The Action is free to use and needs no account.

[Website](https://codeplumb.dev) · [CodePlumb on GitHub](https://github.com/jbknick/codeplumb) · [Install guide](https://codeplumb.dev/install/) · [Pricing](https://codeplumb.dev/pricing/)

## Why you might want it

A diff shows which lines changed. It doesn't show how the change fits into the rest of the code. That gap gets wider when coding agents write a lot of the code, because an agent is quick to write a new helper instead of finding the one you already have.

Three problems tend to get through review:

- Duplicate code: a function that already exists gets written again under another name, and from then on a bug fix has to land in two places.
- Import cycles: two files end up importing each other, directly or through a chain, which makes the code hard to test, split up or load in the right order.
- Boundary crossings: code in one part of the app reaches into a part it was meant to stay out of, such as UI code importing database code.

CodePlumb maps your code (its functions, who calls whom, and what imports what) and compares the map before and after each pull request. This Action runs that comparison in your CI.

## What it looks like

Each pull request gets one comment. Every push updates the same comment instead of adding a new one.

![The CodePlumb comment on a pull request that adds an import cycle: a risk score, a failed gate naming the cycle, duplicates, changed symbols and the code that uses them](https://raw.githubusercontent.com/jbknick/codeplumb/main/docs/readme/action-comment.png)

From top to bottom, the comment has:

- a risk score from 0 to 100, which goes up with changed or removed exports, the number of places that use the changed code, boundary crossings, and complex or untested functions
- the gate result: whether the pull request breaks a rule your team set to block, and which finding did it
- new code that copies code you already have
- each function, class or type the pull request adds, changes or removes, with how many places use it directly and how many more it could reach further out
- other open pull requests against the same base branch that change the same files
- the code that uses what changed, with file and line, and any boundaries the change crosses

In `check` mode the same findings show as a GitHub check run, with an annotation on the line that caused each one:

![The CodePlumb check run failing on a new import cycle, with an annotation on src/post.ts](https://raw.githubusercontent.com/jbknick/codeplumb/main/docs/readme/action-check.png)

## Quick start

Add `.github/workflows/codeplumb.yml` to your repository:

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

Open a pull request and the comment shows up. You don't need an account or an API key. `fetch-depth: 0` gives the Action both the base and the head commit, so it can compare them.

Out of the box every finding is a warning and the job never fails, so you can see what CodePlumb finds in your code before you decide what to enforce.

## What happens in the job

1. It installs a pinned CodePlumb release on your runner and checks it against a SHA-256 checksum.
2. It maps the code at the pull request's head and compares it with the base commit.
3. It checks the result against your rules in `.codeplumb/rules.json`, read from the base commit.
4. It posts or updates the comment, the check run, or both.

It works with TypeScript, JavaScript, Go, Java, Python, C#, Rust and Clojure. It doesn't call any AI model, and your code never leaves the runner.

## Make a rule block the merge

Install CodePlumb locally ([install guide](https://codeplumb.dev/install/)), then pick the checks you want to enforce:

```sh
codeplumb baseline write          # record the cycles and duplicates you already have
codeplumb rules mode cycles block # new import cycles now fail the check
```

Commit `.codeplumb/baseline.json` and `.codeplumb/rules.json`. You can also set `duplicates`, `suppressions`, `crossings` or one of your groups to `block`.

How blocking works:

- Only a finding from a check set to `block` fails the job, along with a missing lead approval (below) and, on a Team plan, a boundary your team set to check. Everything else stays a warning.
- The baseline means you're only held to what a pull request adds. Problems that were already in the code when you wrote the baseline never block. Commit the baseline before you set `cycles` or `duplicates` to `block`: without one, every cycle that touches a changed file blocks.
- Rules, waivers, the baseline and `CODEOWNERS` are all read from the base commit, so a pull request can't loosen its own rules.
- If a language's analysis isn't accurate enough to trust, CodePlumb won't block on it. The finding stays a warning with the note `block not applied: <lang> edge precision <p> is below 0.97`.
- If CodePlumb itself hits an error, the job doesn't fail. The result is neutral and says the pull request wasn't checked.

To let one finding through, `codeplumb waive <key> --reason <text> [--days N]` adds one finding to `.codeplumb/waivers.json` for up to 90 days. The key is the finding's `key` in `codeplumb check --json`. A waiver only counts once it's on the base branch: one added in a pull request shows as a `waiver added` warning and takes effect after that pull request merges.

### Rule changes need a lead's approval

A pull request that changes anything under `.codeplumb/` needs an approving review from an owner of `.codeplumb/` in the base commit's `CODEOWNERS` (for example `/.codeplumb/ @lead-ana`), on the pull request's current head commit. The author's own approval doesn't count. If the base commit's rules block anything, a missing approval fails the job; otherwise it's a warning. With blocking rules and no `CODEOWNERS` file, a `.codeplumb/` change fails as unapproved. The `pull_request_review` trigger in the quick start re-runs the job when a review is submitted or dismissed, so an approval turns the check green without a new push.

If the owner is a team, the workflow token can't see who's in it, and the gate warns `cannot verify team owners; require code owner review in branch protection`. In that case, turn on required code owner review in branch protection.

### Make it a required check

In your branch protection rule, require the job's status check (`codeplumb` in the quick start), or the `CodePlumb` check run if you use `mode: check` or `both`. Turn on required review from code owners too.

## Modes

The gate runs in every mode; the mode only picks where results show. The default comment mode needs pull-requests: write. mode: check is the least-privilege setup: contents: read, checks: write, pull-requests: read.

| Mode                | What you get                                                      | contents | checks | pull-requests |
| ------------------- | ----------------------------------------------------------------- | -------- | ------ | ------------- |
| `comment` (default) | One comment on the pull request, updated on each push             | read     | none   | write         |
| `check`             | A check run named `CodePlumb`, with an annotation on each finding | read     | write  | read          |
| `both`              | The comment and the check run                                     | read     | write  | write         |

The workflows for [`check`](https://github.com/jbknick/codeplumb/blob/main/action/examples/check.yml) and [`both`](https://github.com/jbknick/codeplumb/blob/main/action/examples/both.yml) differ from the quick start only in `mode:` and `permissions:`. For `check`:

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

## Show findings in GitHub code scanning

The Action reports through the comment and the check run. To also send the findings to GitHub code scanning, run the CodePlumb command line tool in a separate workflow and upload its SARIF 2.1.0 output with `github/codeql-action/upload-sarif`:

```yaml
name: codeplumb-sarif
on:
  pull_request:
  push:
    branches: [main] # your default branch

jobs:
  sarif:
    runs-on: ubuntu-latest
    permissions:
      contents: read
      security-events: write # upload-sarif needs this
    steps:
      - uses: actions/checkout@v7
        with:
          fetch-depth: 0 # the pull request step needs the base commit
          ref: ${{ github.event.pull_request.head.sha || github.sha }}
      - uses: actions/setup-node@v7
        with:
          node-version: "26"
      - name: Write the SARIF report (pull request)
        if: ${{ github.event_name == 'pull_request' }}
        # Exits 1 when a finding of a check set to block is new, so the upload below must run anyway.
        run: npx -y codeplumb check --base ${{ github.event.pull_request.base.sha }} --sarif --output codeplumb.sarif
      - name: Write the SARIF report (default branch)
        if: ${{ github.event_name == 'push' }}
        run: npx -y codeplumb check --sarif --output codeplumb.sarif
      - uses: github/codeql-action/upload-sarif@v4
        if: ${{ !cancelled() && hashFiles('codeplumb.sarif') != '' }}
        with:
          sarif_file: codeplumb.sarif
          category: codeplumb
```

- Findings show only on the pull request, as code scanning annotations and a code scanning check. The `push` run on your default branch has no base to compare with, so it uploads an empty analysis; it gives the pull request's code scanning check a default-branch analysis to compare against, and it indexes the repository to do so. It puts no findings in the Security tab.
- `codeplumb check --sarif --output <file>` writes the report as SARIF 2.1.0. `--base <ref>` names the commit to compare with, and the rules are read from that commit.
- The rule ids are `codeplumb/boundary`, `codeplumb/cycle`, `codeplumb/duplicate`, `codeplumb/suppression`, `codeplumb/forbid`, `codeplumb/policy`, `codeplumb/undeclared-import`, `codeplumb/unchecked` and `codeplumb/size` (a size warning, off by default). A finding that blocks has the level `error`, any other finding `warning`, and a waived one `note`.
- Exit codes: 1 when a finding blocks, which fails the job after the upload (add `continue-on-error: true` to the report step if the job should only upload); 2 for a usage error, such as a `--base` ref that does not resolve or an `--output` file that cannot be written, with no report written; 0 otherwise. An internal CodePlumb failure also exits 0 and the report says the run did not complete, so a CodePlumb problem never fails the job.
- A pull request from a fork gets a read-only token, so the upload step can't write to code scanning there.
- The example runs the latest `codeplumb` from npm. To pin it, use `npx -y codeplumb@<version>`.

## Security and privacy

- The Action never asks for `contents: write`. It doesn't push, tag, label, merge or edit workflows.
- The default comment mode needs `pull-requests: write` to post its comment. `mode: check` is the least-privilege setup.
- Everything runs on your runner. Nothing is sent anywhere unless you set the `team-server`, `team-org` and `team-token` inputs.
- It fails open: a CodePlumb error never fails your build.

The [security brief](https://github.com/jbknick/codeplumb/blob/main/action/SECURITY-BRIEF.md) lists everything it runs, reads and writes.

## Free to use

The Action and the gate are free and need no account. CodePlumb is open source under Apache-2.0.

[CodePlumb Team](https://codeplumb.dev/pricing/) plans add a hosted hub for your team: warnings that reach pushed branches, agent sessions and code that depends on a change, function descriptions shared between machines, and your repos' health over time. The `team-server`, `team-org` and `team-token` inputs connect the Action to it. Under the list of overlapping pull requests, the comment has one line about CodePlumb Team; `team-hint: off` removes it.

With a team server that supports it, the comment also names the changes that collide with the pull request and says which should land first. That advice never fails the job, and `landing-order: off` leaves it out. To hold a pull request back until its turn, see the [landing order check](https://github.com/jbknick/codeplumb/blob/main/action/README.md#landing-order-check).

## More about CodePlumb

The Action is one part of [CodePlumb](https://codeplumb.dev). The same checks run on your machine and inside coding agents such as Claude Code and Codex CLI, where an agent hears about a new duplicate or cycle at the end of its turn, before the pull request is opened. The source, the command line tool and the docs are at [github.com/jbknick/codeplumb](https://github.com/jbknick/codeplumb).

## Inputs

No input is required. `precise` is `off` by default; `on` starts the runner's precise indexers, and those for Java, .NET and Rust run the repository's build and clj-kondo runs its `.clj-kondo` hooks, so turn it on only for pull requests from people you trust (not forks). Every input, its default and what it does are in the [Action reference](https://github.com/jbknick/codeplumb/blob/main/action/README.md#inputs-and-outputs).

## Pinning

`v1` moves with each v1 release. Pin `v1.x.y` or a commit SHA to stop it moving. To install another CodePlumb release, set `version` and `sha256` together.
