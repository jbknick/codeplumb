# Contributing

Thanks for wanting to help. The project is at an early stage and its contracts still change, so read this page and then [`docs/SPEC.md`](docs/SPEC.md) before you open a PR.

## Before you start

- Ask questions and float ideas in [Discussions](https://github.com/jbknick/codeplumb/discussions).
- Report bugs and concrete feature requests in [Issues](https://github.com/jbknick/codeplumb/issues/new/choose), using the templates.
- For anything larger than a small fix, comment on the issue (or open one) first so we can agree on the approach before you write code. Issues labeled `good first issue` or `help wanted` are good places to start.
- Report security problems privately as described in [`SECURITY.md`](SECURITY.md), not in a public issue.

## Contributing through a guided program

If you joined through a guided program, follow the program's steps alongside this page. The rules here apply the same way: one issue per PR, `pnpm check` passing locally, and review by the code owner before merge. Ask questions about the program in the program itself, and questions about this project in Discussions or on the issue you are working on.

## Set up

You need Node 26 (see `.nvmrc`) and pnpm 10.31.0. The pnpm version is pinned in `package.json`, and `corepack enable` picks it up.

```sh
git clone https://github.com/<you>/codeplumb.git
cd codeplumb
pnpm install
pnpm build    # writes plugin/dist/ (CLI, MCP server, explorer)
pnpm check    # biome + tsc + vitest
pnpm build && pnpm --filter @codeplumb/explorer e2e    # only for explorer changes: the browser tests
```

To try the plugin in Claude Code from your clone, follow [`docs/INSTALL.md`](docs/INSTALL.md). The explorer has its own notes, including how to run it against the mock API, in [`packages/explorer/web/README.md`](packages/explorer/web/README.md).

## Rules for a PR

These come from [`AGENTS.md`](AGENTS.md) (imported by [`CLAUDE.md`](CLAUDE.md)), which the coding agents that work on this repo also follow.

1. Follow the spec. [`docs/SPEC.md`](docs/SPEC.md) defines the contracts. If an issue conflicts with it, follow the spec and say so in the PR. To change a contract, edit the spec in the same PR and say so.
2. Run `biome check` on the files you changed, `tsc -b` if you changed code, and the vitest folders you touched before you open or update a PR (the `check` workflow runs `pnpm build` and the full `pnpm check` on every PR and on `main`). If the PR touches `packages/explorer` or the mock data it serves, also run `pnpm build && pnpm --filter @codeplumb/explorer e2e` and make sure it reports 0 failed. Neither `pnpm check` nor the workflow runs the e2e suite, so a red e2e test is only noticed if the PR author runs it. Paste the summary line in the PR. Playwright rewrites some tracked images under `docs/milestones/screenshots/`; revert the ones you did not mean to change. `pnpm fmt` applies Biome fixes. Several checkouts or worktrees may run `pnpm check` at the same time, and files that git ignores do not fail it.
3. Keep private code and data out. This repo is public, so never commit code, descriptions, graph dumps or screenshots from a private repository. Tests and screenshots use `fixtures/` and the explorer mock's synthetic scenarios only. Private eval data goes in the git-ignored `evals/private/`.
4. Add only dependencies listed in section 2 of the spec. If you need another one, propose it in the issue first.
5. Keep each PR to one issue and put `Closes #<n>` in the description. A branch name like `codeplumb/<issue-number>-<slug>` is welcome but not required on forks.
6. Update `README.md` in the same PR when you change user-visible behavior, commands or views. The Commands table, Status table and Quick start must match `main`. If a view's look changed, run `pnpm build && pnpm readme:media` and commit the changed files under `docs/readme/`. That needs Chromium for Playwright: `pnpm --filter @codeplumb/explorer exec playwright install chromium`.

## Releases

The root `package.json` holds the version. `plugin/.claude-plugin/plugin.json` and the workspace `package.json` files must match it, and `pnpm check` fails and names the file when one does not. `claude plugin update` only picks up a build when the plugin version changed, so maintainers cut a release when plugin content should reach users:

```sh
pnpm release <patch|minor|major|x.y.z>   # clean tree required
```

It bumps every version file, adds a dated section to `CHANGELOG.md` from the commit subjects since the last `v*` tag (entries under a `## Unreleased` heading move into that section, ahead of the subjects, and the heading is removed), commits `Release v<version>` and tags `v<version>`. It then runs `pnpm build` and packs `dist/codeplumb-<version>.tgz`, `dist/codeplumb-protocol-<version>.tgz`, `dist/codeplumb-plugin-<version>.zip` and the npm package `dist/codeplumb-npm-<version>.tgz`, each with its `.sha256` file (`pnpm release:pack` runs only that step for the current version). It never pushes, uploads or publishes, so review the commit, then push the branch and the tag, create the GitHub release and publish to npm yourself:

```sh
git push -u origin HEAD && gh pr create --fill     # from a release branch; squash-merge the PR
git fetch origin && git checkout --detach origin/main && git tag -f v<version> && git push origin v<version>
pnpm build && pnpm release:pack                    # the merge commit is what ships
gh release create v<version> dist/codeplumb-<version>.tgz dist/codeplumb-<version>.tgz.sha256 dist/codeplumb-protocol-<version>.tgz dist/codeplumb-protocol-<version>.tgz.sha256 dist/codeplumb-plugin-<version>.zip dist/codeplumb-plugin-<version>.zip.sha256 dist/codeplumb-npm-<version>.tgz dist/codeplumb-npm-<version>.tgz.sha256 --notes-from-tag
npm publish ./dist/codeplumb-npm-<version>.tgz        # asks for your npm one-time password; the ./ matters on npm 12
```

Publishing the GitHub release starts the `mcp-registry` workflow (`.github/workflows/mcp-registry.yml`). It waits up to 20 minutes for `codeplumb@<version>` to appear on npm (`mcp-publisher wait-for-npm`), then publishes `dev.codeplumb/codeplumb` at that version to the MCP Registry with `mcp-publisher` and checks that the registry version equals npm's. If the wait times out, run `npm publish` and start the workflow again from the Actions tab with the version. Check by hand any time with `node scripts/registry.ts check` (read-only; exit 1 when the registry and npm differ). The workflow (not run for prereleases) reads the secret `MCP_REGISTRY_PRIVATE_KEY` of the GitHub Environment `mcp-registry` (Deployment branches and tags: Selected branches and tags, with a branch rule `main` and a tag rule `v*`) (the hex Ed25519 key for the TXT record on `codeplumb.dev`; see [MCP Registry authentication](https://modelcontextprotocol.io/registry/authentication)); it is passed through the environment only.

Once the assets are uploaded, point the public marketplace at the new plugin zip in its own PR: `pnpm release:marketplace <version>` rewrites `.claude-plugin/marketplace.json` with the zip's URL and SHA-256. Never point it at an asset that is not uploaded yet.

Do not bump versions in ordinary PRs.

The tarball is one file for every platform. It holds `plugin/` (`bin/`, `dist/`, `deps/` when it exists, `agents/`, `skills/`, `hooks/`, `.claude-plugin/`, `.mcp.json`), `LICENSE`, and the `package.json` and `package-lock.json` from `scripts/release-deps/`, which pin the native dependencies the bundle leaves external (the `external` list in `tsup.config.ts`). A runner installs it with the one line in the README's "Install in CI" section, and `npm ci` reads that lockfile. Whenever you change the version of one of those packages in the root `package.json`, make the same change in `scripts/release-deps/package.json` and regenerate the lockfile there (`npm install --package-lock-only --ignore-scripts` inside `scripts/release-deps/`); `pnpm check` fails and names the package when the versions differ. A package that is not in the root `package.json` (`onnxruntime-node`, which `@huggingface/transformers` depends on) is checked against nothing, so check its version against `pnpm-lock.yaml` yourself. The same packages, split in two sets, are what an installed plugin installs on first use (docs/SPEC.md section 4, "deps/"): `scripts/release-deps/core/` (SQLite, sqlite-vec, the oxc parser and resolver, ast-grep) and `scripts/release-deps/embed/` (`@huggingface/transformers`, `onnxruntime-node`), each a `package.json` and `package-lock.json` that `pnpm build` copies to `plugin/deps/<set>/`. After regenerating the combined lockfile, regenerate each set's from it so the versions stay the same: copy `scripts/release-deps/package-lock.json` into the set's folder and run `npm install --package-lock-only --ignore-scripts` there, which drops the packages the set does not use.

The npm package `codeplumb` holds the same `plugin/` entries, `LICENSE`, `README.md`, `bin/codeplumb.js` (from `scripts/npm/`) and a `package.json` with no dependencies, under `package/`. Its bin copies the package once per release into the data dir and runs from there, so the native dependencies install exactly as for an installed plugin. Every manifest in `scripts/release-deps/` lists the packages whose install scripts must run in `allowScripts`: npm 12 (Node 26) skips any that are not listed, so add a new native package there too.

The plugin zip holds the same `plugin/` entries and `LICENSE` under one top directory `codeplumb/`, and nothing from `scripts/release-deps/`: a `package.json` there would make Claude Code install dependencies when it adds the plugin. It is written for a marketplace `archive` source, which fetches it over HTTPS and checks its sha256. Its entries are sorted, every timestamp is the tagged commit's, and `bin/codeplumb` keeps mode 0755, so two runs on the same commit give the same bytes.

`pnpm check` only warns when `plugin/` or the packages bundled into `plugin/dist` changed since the last tag without a version bump, because a hard failure would break every feature branch. Run `pnpm version:check --strict` before tagging to turn that warning into an error.

## Review

A ruleset protects `main`. Changes land through pull requests, force-pushes and branch deletion are blocked, and PRs merge by squash only. Each PR needs one approving review, and [`.github/CODEOWNERS`](.github/CODEOWNERS) makes the code owner's approval the required one. The `dco` check (see License and sign-off) and the `check` workflow (`.github/workflows/check.yml`: `pnpm build`, then `pnpm check`, with a read-only token and no secret) run on every PR. The ruleset does not require either one yet.

The maintainer reviews each PR against the rules above (spec, `pnpm check`, private data, dependencies, one issue per PR, README), may ask for changes, and merges when it is ready. Pushing to your PR branch updates the PR, so you do not need to open a new one.

## License and sign-off

By contributing you agree that your contribution is licensed under the [Apache License 2.0](LICENSE), like the rest of the project. You certify that you have the right to submit it under that license with the [Developer Certificate of Origin](https://developercertificate.org/) (DCO). There is no CLA. Every commit in a PR needs a `Signed-off-by` line that matches the commit's author (name and email). `git commit -s` signs off with your committer identity, so keep your author and committer identity the same (`git config user.name` and `user.email`):

```sh
git commit -s -m "Fix the thing"
```

The `dco` check on each PR fails and names every commit whose `Signed-off-by` line is missing or does not match its author. To fix it, amend the last commit, or sign off every commit since the branch point, then force-push:

```sh
git commit --amend -s --no-edit          # the last commit
git rebase --signoff upstream/main       # every commit on your branch
git push --force-with-lease
```

`upstream` is `jbknick/codeplumb` in a fork (`git remote add upstream https://github.com/jbknick/codeplumb.git`); use `origin/main` if you branched from a clone of this repo. The check compares the email case-insensitively. Commits that GitHub bots such as Dependabot author pass when their sign-off has the bot's name.

Everyone taking part is expected to follow the [Code of Conduct](CODE_OF_CONDUCT.md).
