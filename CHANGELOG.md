# Changelog

One section per release, newest first. Written by `pnpm release`.

## 0.24.1 - 2026-12-29

- perf(indexer): profile init phases and cut cold index CPU time (#733)
- fix(review): rank direct and potential consumers with pathConfidence and fanIn (#731)
- Batch git blob reads and preload ConsumerGraph metadata to speed up review --json (#43) (#730)
- Make targeted working-layer indexing O(edit) to fix hook latency (#40) (#729)
- Fix P0 accuracy bugs and unbounded trace hang (#725)
- fix(team): reuse existing SCIP indexes when building upload snapshots (#732)
- Follow symlinks in plugin/bin/codeplumb launcher (#649) (#724)
- Marketplace and claude-directory to v0.24.0 (#728)

## 0.24.0 - 2026-12-29

New: anonymous usage analytics, on unless you opt out. `init` asks, and an existing install shows one notice; nothing is sent before that. Turn them off with `codeplumb telemetry off`, `CODEPLUMB_TELEMETRY=off` or `DO_NOT_TRACK=1`. No index rebuild. Protocol stays at 10.

- Usage analytics count which CodePlumb tools and commands run and how often tools fail, with a fixed error code, under a random install ID. If you are signed in to CodePlumb Teams, your organization's short name is included. Never code, paths, repository names, prompts, tool arguments, your name or your email. They are off in CI. The README's Usage analytics section lists every field.
- New `codeplumb telemetry [status|on|off]`.
- `rules.json` takes lint rules, and `codeplumb rules lint` runs the linters you have installed after you say yes at a terminal, once per repository on each machine.
- A plan's estimated change area shows on the project map, where you can edit and confirm it.
- The `map` and `origin` skills load again in agents that parse their frontmatter strictly.

## 0.23.0 - 2026-12-28

Store schema 36: the index is rebuilt once on first use. Descriptions, labels, ignores and waiting reviews are kept; embeddings must be made again with `codeplumb embed`. Protocol stays at 10.

- The recipe reviewer can approve or reject template rules again. If you have template rules stuck in review, run the reviewer again (`/codeplumb:sync`, and say yes to recipes) and repeat while it reports more work: it stops after 8 items a run. You do not need a new init.
- A flagged template rule now stays proposed, and `codeplumb recipe status` and `recipe adopt` show the reviewer's reasons.
- Precise mode: calls and other edges are no longer lost when scip-typescript is installed. An inferred edge stays where the indexer does not resolve the reference. Measured on TypeScript only; Go, Java, Python, C# and Rust share the rule, and Clojure is unchanged.
- Your own `core.hooksPath` survives an index rebuild. If you already ran `codeplumb hooks uninstall` after such a rebuild, set your path again by hand.
- `forbid` rules in `rules.json` can use a syntax `pattern` in place of a regex, so a ban matches code and not comments or strings: TypeScript and JavaScript, TSX, Go, Java, Python, C# and Rust.
- New `/codeplumb:plan`: turns a plan in words into a proposed area with its blast radius, saved on your machine without the plan text. The map does not show the area yet.
- The project map has a `Color by` choice: duplication, crossings, hubs or largest fan-in.
- `codeplumb init`, `index` and `doctor` now name the recipe rules that were skipped because they ran out of time.
- Pull request comment: the new `origin-bug-labels` input names your bug labels, and text from the repository no longer creates live references.
- Bug origin: owner names are kept out of revert, branch merge and Bitbucket merge titles.
- Team: concurrent uploads from one clone no longer break each other's checkout.
- Team: uploads and the cross-repo lookup include routes that move because a mount prefix changed in another file.

## 0.22.0 - 2026-12-28

Store schema 35: every local index is rebuilt once after the update. Protocol stays at 10.

The recipe engine is now version 5: approved recipe rules show as stale until you review them again, and they stay applied.

- Weakening hits: raising or deleting a size limit in `rules.json` is now reported, as a warning that never blocks.
- Weakening hits have fewer false alarms and close several gaps: casts that only moved, type test files, `expect.poll`, multi-line template literals and more forms of test cases; `codeplumb check` honors your ignore list for these warnings.
- The catch log marks a duplicate or boundary catch fixed only when the problem is gone.
- Request rules read more calls: awaited or parenthesized calls, the method from a member name, environment base URLs and Go route prefixes; the axios and ky templates need one rule per call shape.
- Hono mounts and router factories no longer take a parameter, local or twice-declared name for another router, which gave routes a wrong prefix.
- The recipe gate no longer fails a rule because an identical approved rule already covers its calls, and a rejected rule stays rejected.
- Cross-repo lookup: it keeps room for changed keys, checks a route file's hash before using its handler, and reads the base with less work; the pull request comment says when the lookup did not finish.
- Updating the index after a commit keeps uncommitted manifest edits out of the main layer, and picks up committed dependency changes in every language, such as `go.mod` and `Cargo.toml`.
- Commands and servers wait for an index that another process is creating, and several processes can rebuild an old index at once without failing.
- An index rebuild keeps every usage record, and says when it drops embeddings or when kept rows are still waiting.
- Bug origin: fixes that touch submodules no longer fail, add-only fixes are described as lines around the fix, and merge commit titles no longer name the branch owner.
- Team: monthly counts are added up across the worktrees of a repository.
- Team: the Action's `team-rule-uses: on` and `codeplumb upload --rule-uses` send how many uses each forbid rule has (off by default).
- Team: `codeplumb config set team.originUpload false` removes the `codeplumb_origin_upload` tool.
- Team: the client follows no redirect from the server and limits the size of short answers.
- Updated `hono` to 4.13.28 (GHSA-fchq-xxfc-3c5m).

## 0.21.0 - 2026-12-27

Protocol 10: the bug-origins route accepts a fix pull request's report and an optional explanation; an older server is still supported.

- The cross-repo section of the pull request comment and of `codeplumb changes` now also reports routes the branch removes or re-registers.
- The base pass behind that section is bounded and can be stopped, so a slow one no longer costs the section; when the check is skipped, the comment says so.
- Registration-line edits and handlers changed in another file are found.
- `codeplumb origin --upload` and the `codeplumb_origin_upload` tool send a fix pull request's bug-origin report to the server.
- A fix pull request's comment lists the possible causes of the bug.
- The Action uploads the bug-origin report.
- An index reset after a schema change keeps descriptions, overviews, recipe rule drafts, the backlog and the usage log.

## 0.20.0 - 2026-12-26

Protocol 9: a `main` upload carries rule uses (protocol 8) and file size metrics in the health record (protocol 9); an older server is still supported.

`codeplumb health --json` drops its `local` object; the two file size numbers are in `metrics`.

- Upload: file size metrics in the health record (#541)
- Upload: uses per forbid rule (#539)
- Marketplace and claude-directory to v0.19.0 (#533)
- pnpm eval:recipes: skip and name a labeled repository that has no recipe (#494) (#534)

## 0.19.0 - 2026-12-26

Protocol 7: endpoint records and a cross-repo lookup; an older server is still supported.

Store schema 34: every local index is rebuilt once after the update.

- Comment and codeplumb changes: callers in other repositories (#459) (#531)
- Upload: endpoint records for main and for a change set (#458) (#529)
- Protocol 7: endpoint records and the cross-repo lookup (#457) (#527)
- Tests: ratio tests for cost, baseline-subtracted limits for hooks (#498) (#525)
- Hono mounts: keep the prefix of a router held in a const built by a factory; read .on(CONST) methods (#521) (#523)
- Request rules: bases in constants, the environment and client instances; unread bases link at low (#493) (#520)
- Catch log: a catch is fixed only when its check ran for the file (#512) (#519)
- Recipe templates: yield gate ignores rejected receivers; templates before detection (#505) (#517)
- Size check: warn at Stop only on a turn that grew the file; bounded base reads (#503) (#515)
- Request rules: receiver check respects scope, is linear and does not depend on load (#504) (#513)
- Forbid imports: fire on imports only, keep the hit when unsure (#500) (#510)
- Weakening hits: read real casts, skip comments and strings, follow renames (#499) (#509)
- Mount prefixes: type arguments, alias exports and factory routers (#492) (#508)
- Tests: turn the load-sensitive timing tests into ratio tests (#495) (#506)
- Health: record file sizes in the index and show large files (#466) (#488)
- Check: warn when a change makes a large file larger (#465) (#487)
- Spike: false alarms of the weakening hits on merged pull requests (#462) (#486)
- rules stats: count the uses a forbid rule still has (#464) (#485)
- Request templates for init, and a Hono OpenAPI template (#452) (#483)
- Recipe request rules for Go (#451) (#482)
- Recipe detect: list the request calls no rule reads (#453) (#481)
- Spike: can recipe rules record tRPC procedures and client calls? (#455) (#480)
- Check: flag type escapes and removed tests as soft weakening hits (#461) (#478)
- Recipe: link request sites to endpoints through the client-call matcher (#450) (#476)
- Rules: a forbid rule can name what to use instead, and match imports (#463) (#475)
- Recipe engine: keep the mount prefix of a re-exported router and of a factory's router (#474)
- Recipe: a request rule kind for TypeScript, with a helper that reads a path after a base (#473)
- Gate: report changed files it did not analyze, and report git failures (#447)
- Doctor: run only the stop hook command CodePlumb installs (#446)
- Action: precise indexers are off unless the workflow turns them on (#445)
- Pin workflow actions to commit SHAs and update SECURITY.md (#444)
- Marketplace and claude-directory to v0.18.0 (#442)

## 0.18.0 - 2026-12-23

- New by default: the Action's comment lists other open pull requests that change the same files, with one line about CodePlumb Team under the list; `team-hint: off` removes that line (#434, #435)
- New by default when the three team inputs are set and the team server supports it: the comment names colliding changes and which should land first; `landing-order: off` leaves out the landing order advice (#436)
- Comment: keep the overlap section beside collisions (#440)
- Action: landing-order: block keeps a check run red until its turn (#437)
- Comment: name the open changes that collide with a pull request (#436)
- Action: team-hint input for the CodePlumb Team line (#435)
- Comment: list open pull requests that change the same files (#434)

## 0.17.0 - 2026-12-22

- Changed exit code: `codeplumb upload`, with or without `--descriptions`, now exits 3 instead of 1 when the team server refuses the upload with HTTP 402 (#416)
- Changed exit code: `codeplumb team sync-descriptions` now exits 0 instead of 1 when the team server refuses the request with HTTP 402; it logs the server's message and reports what it filled (#416)
- Marketplace: open pull request warnings are not tied to a plan (#417)
- Follow the server's feature list and stop asking after a 402 (#416)
- Read the pull's features and second approval from the team server (#415)
- Action: add a team server example workflow and warn on partly set team inputs (#414)
- Action: the comment footer says "deterministic checks" instead of "no model calls" (#408)
- Marketplace and claude-directory to v0.16.2 (#406)
- README: describe the blend of the agent's model and deterministic tools instead of claiming no model calls (#407)

## 0.16.2 - 2026-12-21

- Run on Node 22.14 or newer instead of Node 26 only (#404)
- Marketplace and claude-directory to v0.16.1 (#403)

## 0.16.1 - 2026-12-21

- Backtest: report changed files a rule's globs match that forbid rules never check (#392) (#399)
- README: reframe as an AI plugin: Quick start, what runs on its own, Skills; CLI and Installation moved below the features (#350) (#400)
- Backtest: ^ and $ anchor to a line, and a longer run gets more regex time (#391) (#398)
- Indexers: run one shard at a time by default (#401)
- Action: pin actions/setup-node to v7.2.0 (#397)
- README: state the MCP tool list is fixed and what team sync does (#379)
- Marketplace and claude-directory to v0.16.0 (#396)

## 0.16.0 - 2026-12-20

- License: from this release the code is Apache-2.0 (see [LICENSE](LICENSE)). Version 0.15.x and earlier remain under AGPL-3.0.
- import-linter import: warn for dropped options, honor as_packages = false, read importlinter.toml, first config file only (#390)
- Import: forbid rules become deny lists, not allow-lists of the groups at import time (#389)
- eslint-boundaries import: read boundaries/dependencies, policies and object selectors (#384)
- setup: decide Antigravity registration the way doctor does (#386)
- Nx import: check tags on several dimensions the way Nx does (#381)
- [LIC-6] Trademark mark and line in the README (#378)
- [DIST-1] Publish to the MCP Registry on every release (#377)
- [LIC-5] State that the hosted Team service is closed and not in this repo (#376)
- [LIC-3] DCO sign-off check for contributions (#374)
- [DIST-2] Marketplace README: SARIF code-scanning example (#373)
- [LIC-4] CHANGELOG: 0.15.x and earlier stay AGPL-3.0 (#372)
- [LIC-2] Relicense to Apache-2.0 (#371)
- Lint: exclude the claude-directory copies of agents and skills, like the plugin's (#370)
- Approval: report a .codeplumb/ change as unapproved when the base has no CODEOWNERS (#369)
- Marketplace README: say at the top that the Action is free (#368)
- Security brief: say where the analysis runs and how to pin by commit SHA (#367)
- fix(claude-directory): skills never run downloaded install commands (#366)
- Marketplace and claude-directory to v0.15.4 (#365)

## 0.15.4 - 2026-12-18

- fix(claude-directory): drop MCP install steps flagged by directory review (#363)
- Haiku rule-reviewer: Stop blocks until judgment-rule findings are fixed or disputed (#362)
- fix: remove background frontmatter key from remaining claude-directory agents
- fix: pass all Claude Plugin Directory validation checks and add icon
- Rules audit: linear-time scanning (CodeQL polynomial regex alerts) (#360)
- feat: add clean claude-directory subfolder for Claude Plugin Directory (#358)
- Rules audit: absolute @ imports resolve against the real repo root
- Rules audit: /codeplumb:rules-audit skill with status and submit MCP tools (#348)
- chore: add glama.json maintainer manifest
- docs: add Glama MCP server badge to README

## 0.15.3 - 2026-12-18

- Add mcpName to npm package manifest for Official MCP Registry
- Reframe README and plugin descriptions plugin-first (#353)
- Eval fixes: BLIND tuning repos, review-no-answer is error, combined report role (#352)
- doctor --deps: report missing precise-mode indexers with pinned install commands; add doctor skill (#346) (#351)
- Marketplace: point at the v0.15.2 plugin zip (#343)
- Point docs and the dogfood workflow at jbknick/codeplumb-action@v1 (V3T-18 follow-up) (#340)
- Rewrite the Marketplace README for people new to CodePlumb (#344)

## 0.15.2 - 2026-12-17

- Fix the adapters snapshot and check cleanup tests (#341)
- A change set from a dirty checkout holds only committed content (#338)
- check: an invalid baseline.json warns and does not block (#339)
- Fix open code scanning and Dependabot alerts (#337)
- Marketplace: point at the v0.15.1 plugin zip (#336)

## 0.15.1 - 2026-12-14

- Doctor reads project hooks, dedupes Antigravity roots, refresh Action snapshots (#334)
- Keep the Stop not-checked note when findings fill the cap (#333)
- Gate policy from the base commit; group name plus rule id; doctor and --output fixes (#332)

## 0.15.0 - 2026-12-14

- Fix doctor trust, project setup, boundary names, check --output, comment-only edits and saved rules (#330)
- Fix silent hook failures and explorer stale-state bugs (#329)
- Fix CLI feedback gaps in init, setup, doctor and check (#328)
- check: say when --policy-from finds no rules.json (#326)
- Gate docs: Marketplace README, three example workflows, TEAM.md gate section (#324)
- [V3T-12] scripts/action-repo.ts builds the Marketplace repo tree from action/ and checks it meets the listing rules (#319)
- [V3T-11] Action: a change to .codeplumb/ needs a code owner's approval (#323)
- [V3T-10] Action posture: least permissions per mode, a token check and a security brief (#322)
- Action counts: the upload step sends the gate's counts with a pull request's change set (#321)
- [V3T-15] Opted-in counts are sent by codeplumb report send and team pull, never from a hook (#317)
- [V3T-14] Counts payload: report counts builds the monthly counts, with a dry run and an opt-in switch (#315)
- [V3T-29] The Action's check-run mode: a CodePlumb check run with annotations (#320)
- [V3T-09] Action gate: the job fails on blocking findings in every mode, with a Gate section in the comment (#318)
- Hooks: mark blocking findings Required in CI at turn end, and add the CI line at the re-prompt cap (#316)
- [V3T-07] The gate fails an unwaived suppression or lowered rule, and applies the baseline and waivers (#314)
- [V3T-04] codeplumb check reads policy from the base commit and exits 1 on a blocking finding (#313)
- [V3T-06] Waivers: codeplumb waive writes an expiring waiver the gate can honor (#312)
- Baseline: codeplumb baseline write records existing cycles and duplicates as hashed keys (#311)
- Rules: rules.json version 2 with off, warn or block per check and group, and a bundled precision bar (#310)
- [V3T-01] Spec: teams may opt a rule into blocking at turn end and in CI (#309)
- Precise bar and the SPEC changes of #305 are confirmed by the maintainer (#308)
- Marketplace: point at v0.14.0 (#307)

## 0.14.0 - 2026-12-10

- Precise accuracy: every language meets the 97% edge bar; Clojure in eval:precise (#305)
- D-1: Docs in step with code (#304)
- JS-5: Explorer and docs for JavaScript (#303)
- JS-4: Hooks, check, duplicates, suppressions and recipe rules cover JavaScript (#284) (#302)
- Biome: zero warnings and infos on tracked files (#278) (#301)
- IG-2: Agent-proposed ignores via MCP, init/sync skills, weakening check (#300)
- JS-2: CommonJS require/module.exports edges, .mjs/.cjs and require-only package resolution (#299)
- JS-3: Precise edges for JavaScript: allowJs overlay tsconfig, JSX in .js renders, js-basic.scip (#298)
- Map scip-java's tab-expanded Java columns back to character offsets (#210) (#297)
- Fix recipe untrusted-regex test fixture skipped as minified (#296)
- S-5: Codex apply_patch rename of a test is not a deleted test (#295)
- Prove the Java indexer live: buildable java-basic fixture, regenerated scip, verification doc (#294)
- S-6: Resolve paths and parse input once per Stop hook (#293)
- IG-1: Ignore engine for committed build/vendor/generated output (all languages) (#292)
- JS-1: Index JavaScript files (extensions, dialect helper, CommonJS source type, js-basic fixture) (#291)
- Make uninstall leave no backups, shim, setup state or workspace data; add --purge (#290)
- S-2: Grok matcher parity; doctor reports both Grok files and checks config without the binary (#289)
- Detect dependency-cruiser configs by name; skip unchanged rules.json writes (#288)
- Answer rules_for outside-workspace paths as invalid_input (#287)
- Point the marketplace at the v0.13.0 plugin zip (#268)

## 0.13.0 - 2026-12-10

- Make the full pnpm check pass on main (#266)
- Stop hook benchmark on a 500k-line repo; batch git reads (#265)
- Check Codex apply_patch edits in the hooks (#264)
- codeplumb check: report only crossings the diff adds (#263)
- F-01: precise Clojure edges from clj-kondo analysis (#256)
- F-10: import rules from import-linter, ArchUnit and Sonar (#255)
- F-10: import rules from eslint-plugin-boundaries, dependency-cruiser and Nx (#253)
- F-12: OpenCode and Copilot CLI setup and doctor checks (#254)
- F-11: codeplumb check against the base branch with SARIF output (#252)
- F-08: flag new suppressions and weakened rule files (#251)
- F-09: local catch log and codeplumb stats (#250)
- F-03: codeplumb doctor hook canary (#249)
- F-07: turn-end check with new cycles and capped re-prompt (#248)
- F-06: init infers boundary rules; codeplumb rules review command (#247)
- F-02: codeplumb setup for Codex CLI and Grok Build (#246)
- F-04: codeplumb_rules_for MCP tool (#245)
- Rules model: .codeplumb/rules.json v1 (#244)
- Add hook wrapper: per-host output, exit codes 0/2, Stop re-prompt cap (#241)
- Narrow #229 to the JavaScript proof: drop the Clojure indexer
- Add clojure-lsp as the Clojure SCIP indexer; prove JavaScript is covered by scip-typescript
- Add pnpm eval:origin: rank of the true cause on 30 public fix pairs, and a ranking fixture (#225)
- Phase 0 baseline: precise proof, root causes and recipe trace (#221)
- Add the /codeplumb:origin skill, its Haiku explainer agent and origin tool follow-ups (#223)
- Add MCP tools codeplumb_origin and codeplumb_origin_explain (#220)
- Add codeplumb origin: likely and possible causes of a bug fix (#218)
- Bug origin: function history, dependency closure and the assembled report (#216)
- Bug origin: an explanation schema and checker that refuses links, foreign references and misordered causes (#209)
- Bug origin: blame the lines a fix changed and map the commits to pull requests (#207)
- eval:precise hygiene: fix n8n pnpm setup, document jackson-databind stale documents (#211)
- Bug origin: rank candidate causes with a fixed order and cap the report size (#205)
- eval:precise: bucket every false positive and false negative into five error classes (#203)
- Recipe evals: two blind-labeled tuning repos, backend_bm and water-go (part of #188) (#202)
- Add precise tuning repos and --role so audits never touch held-out repos (#190) (#201)
- Score every shard of a language in eval:precise (#200)
- Recipe generation eval: repo roles in data and a per-work-item lifecycle trace (#193) (#199)
- Precise scorer reads quoted names inside brackets and parentheses (part of #188) (#198)
- Protocol: bug-origin report and candidate schemas with a stable report hash (#197)
- S28: Rerun the proof and update status (closes #37, #41, #42; answers #51) (#187)
- Requests identify the client version, and health numbers are the same on every machine (#183)
- Point the marketplace at v0.12.0 (#185)

## 0.12.0 - 2026-12-08

- Update the precise-mode index test and spec figures for references edges (16 edges, 25 other references) (#184)
- Edge kind: references for a function passed along, not called (#96) (#182)
- R21: Eval: generated recipes on held-out repos (#179)
- TS: interfaces in declare global and declare module blocks become symbols (#176)
- R15: Hooks surface recipe work and uncovered endpoint sites (#175)
- Add codeplumb_conventions and recipe-gap notes in impact and trace (#101) (#174)
- S23: Java and C# packs: methods without a body (#173)
- Action: Recipe section in the PR comment from recipe drift (#172)
- Recipe gate eval: mutations of good rules, gate-only numbers, reviewer harness (#103) (#171)
- S22: Rust pack: type aliases and macro_rules! (#170)
- Use American spelling in recipe review tool and author agent (#168)
- R14: Drift detection and codeplumb recipe drift (#169)
- S21: Rust pack: symbols inside inline modules (#167)
- R18: Other harnesses: foreground loop and headless recipe work (#166)
- R13: Plugin: author and reviewer agents, init and sync skills (#165)
- Uploads report duplication in the health records of a main snapshot (#155)
- R11: codeplumb recipe promote and recipe reject (#164)
- R12: MCP tools: status, claim, submit, review (#163)
- Fix two failing gate checks on main (#161)
- R10: Review decision and the revise loop (#162)
- R08: Rule templates: proposals without a model (#160)
- R09: Work queue and draft submission (#159)
- Docs: README leads with the demo video and the codebase-health tagline (#156)
- R07: Candidates and codeplumb recipe detect / status (#157)
- S27: Docs: toolchain each indexer needs (#154)
- S13: C# shard plan: one run per solution; roll-forward (#152)
- SCIP: scipDescriptor reads backtick names inside [...] and (...) (#150)
- Recipe probes: six deterministic site probes, recipe tables, schema 28 (#76) (#149)
- S18: Edge kind: call detection per language (#148)
- S12: Go shard plan: one run per module; optional extra GOOS (#147)
- SCIP: renders only for JSX tags in .tsx/.jsx with a non-type target (#133)
- S16: Owner attribution for members and nested definitions (#132)
- Plan one rust-analyzer shard per Cargo root (fixes #78) (#131)
- S26: Eval repos: setup step and a large TypeScript repo (#130)
- R05: Only approved rules are applied; recipe adopt (#129)
- S10: TypeScript shard plan (fixes #42) (#128)
- S09: Runner: shards, bounded concurrency, partial results (#127)
- Add blog-api and lms-server held-out repos with hand labels written without CodePlumb (#70) (#126)
- S15: Definition matching: constructors, accessors, same-line symbols (#125)
- R02: Next.js app-router convention and a file endpoint emit (#28) (#124)
- SCIP mapper: tolerate up to max(1, 5%) mismatching definitions before a document is stale (#123)
- R04: Recipe gate: the deterministic checks as one function (#120)
- S25: Eval: audit sample (#122)
- R01: Follow a default-exported router through mount-graph (#29) (#121)
- S08: Mapper: one definitions table for all index files; rebase document paths (#119)
- S03: Eval: verdict on edge recall, edge precision and file coverage (#118)
- Golden SCIP fixtures for Java and TypeScript; C# shapes source without an index (#117)
- eval:precise: break in-repo references down by scope, count stale-lost references, call the old number legacy coverage (#116)
- Keep the tail of an indexer's stderr in a log and classify the failure reason (#115)
- Give scip-typescript a heap limit from machine memory, overridable by precise.maxHeapMb (#69) (#114)
- S04a: Golden SCIP fixtures for Go, Rust and Python (#113)
- S02: Reader: enclosing ranges; scorer: truth edges, precision and recall (#112)
- S05: TypeScript: generated tsconfig outside the tree instead of --infer-tsconfig (fixes #41) (#111)
- Add the recipe lock: schema, canonical hashing, loading, rule states, serialization (#110)
- Point the marketplace at v0.11.0 (#59)

## 0.11.0 - 2026-12-08

- Uploads carry health numbers: protocol 5 (#55)
- Add codeplumb health: duplication, coupling and hub numbers per scope (#30)
- Find the comment size edges by binary search so the size-limit tests run in seconds (#53)
- Roadmap closeout: README and plan docs state the verified status of every item (#52)
- Measure a cold index at 10,000+ files in precise mode (#49)
- Review plan: hooks under 1,500 ms with boundaries, PR comment size and readability (#47)
- M18 measured report: walk time, hubs and ranking in precise mode (#46)
- Measure precise-mode coverage per language and retire the packs bars (#45)
- Tests no longer spawn real SCIP indexers: CODEPLUMB_PRECISE=off under vitest (#39)
- Precise mode is on by default: CodePlumb runs the SCIP indexers (#36)
- Recipes for other stacks: held-out repos, hand labels, measured (#35)
- Verify Linux musl in Docker and state Windows arm64 support from registry metadata (#33)
- Verify Go vendor/ and go.work, re-measure Go duplicate thresholds and descriptions (#32)
- Read several SCIP indexes per repo in precise mode (#31)
- Fix README status: drop dead milestones link, list cut and shipped work (#27)
- Point the marketplace at v0.10.0 (#15)

## 0.10.0 - 2026-12-07

- Draw big monorepos as subsystems and add a blast-radius filter to the project map (#12)
- Clarify AGPLv3 license scope and npx CLI note in README (#11)
- Distribute CodePlumb on npm (npx codeplumb) (#8)
- Add CodePlumb PR comment GitHub Action workflow (#7)
- Fix City-mode crash on short arches and add a per-view error boundary (#3)
- Rewrite README around codebase health and architecture adherence
- Update license reference to GNU AGPLv3 in CONTRIBUTING.md
- Update license reference to GNU AGPLv3 in README.md
- Change license to GNU AGPLv3
- Marketplace: codeplumb points at the v0.9.0 plugin zip (#6)

## 0.9.0 - 2026-12-05

- Add the plan_required error code (402) to the protocol
- [T4-05] README, install guide and Status table describe joining a team (#4)
- Docs: format three markdown files (#491)
- Explorer Liquid Glass app shell and updated README media (#490)
- Make README and public docs concise (#488)
- Add Antigravity, Grok Build, Codex, and multi-harness support (#487)
- Marketplace: codeplumb points at the v0.8.0 plugin zip (#486)

## 0.8.0 - 2026-12-03

- Public marketplace codeplumb: install from GitHub, pinned to the release zip (#484)
- Installed plugin installs its native dependencies into the plugin data dir (#483)
- Every release carries a deterministic plugin zip with its .sha256 (#482)
- CodePlumb casing everywhere; docs show api.codeplumb.dev as the team server (#481)
- Rename gantry to Codeplumb everywhere (#480)

## 0.7.0 - 2026-12-03

- README Status: M9 done, rows for M8, M14, M15 and M18 to M20 (#476)
- gantry index keeps the similar_to edges, so gantry duplicates matches init (#474)
- Clojure module: reader, defining forms, ns requires, four manifests, calls at level 1 (#428)
- The Action uploads the collisions it computed with the pull request's change set (protocol 4) (#475)

## 0.6.0 - 2026-12-03

- Stop hook: one line counts the other open changes that touch what the agent edited (#469)
- Team layer: active agent sessions as their own filter, each with how long ago it last updated (#472)
- Land first: a collision says which of the two changes should land first (#471)
- Own collisions: two of one person's changes collide and are marked as their own (#470)
- gantry_changes and gantry changes: which open changes touch a file, a function or a pull request (#468)
- Team layer: colliding open changes get a tier badge, a Collisions list and map pins (#467)
- Pull request comment: one line counts the other open changes that touch the same code (#466)
- Session change sets: an agent session's uncommitted work uploads when team.upload.working is on (#465)
- Collisions: two open change sets that overlap are reported with a tier, computed locally (#464)
- Boundary check: a team can make crossing a team boundary a required check (#463)
- Upload pushed branches as in-progress change sets (#462)
- Team layer e2e: write light and dark captures for every state (#461)
- Spec: group names point to the one text rule instead of restating it (#460)
- Use American English throughout (#459)

## 0.5.1 - 2026-11-28

- A main upload holds only committed state: it builds from a fresh index of HEAD (#457)
- Team group names reach the agent as cleaned, quoted data (#456)
- Remove a private project name and a local home path from the changelog and the worker spike notes (#455)
- Two explorer e2e specs expect the repo-qualified workspace id, as the app now writes it (#454)

## 0.5.0 - 2026-11-28

- Team login prints the verification URL with the code in it, falling back to the plain URL and the code (#452)
- Protocol: putGroup and putView list conflict and too_large among their errors (#451)
- Team cache pull restarts from page 1 when a later page answers 409 conflict, at most 3 times (#450)
- pnpm check passes on a fresh checkout: tests bundle the CLI and Action from source (#449)

## 0.4.0 - 2026-11-27

- A runtime guard refuses any upload that could carry source, and the description switch is proved to stop every description upload (#447)
- Explorer: team views under a Team heading, a team default for new sessions, read-only team views and Publish to team (#446)

## 0.3.0 - 2026-11-27

- gantry upload --dry-run prints exactly what would be sent and contacts no server; --summary shows counts and sizes per field (#443)
- Descriptions written on one machine fill in on another: a lookup by content key, gantry team sync-descriptions and the start-up pull (#444)
- The pull request comment gains a Team boundaries section: edges from a changed function into a group its team group does not allow, from the team server's groups (gantry team boundaries) (#442)
- Team layer: every open pull request on the project map with its blast radius, filtered by person (#441)
- gantry upload --descriptions sends the descriptions written on this machine to the organisation, complete (#440)
- The Action uploads on a push to the default branch and on pull request events, skips forks, and never fails the job (#439)
- Team boundaries in the end-of-turn note: an edit that uses a group the team has not allowed is named, from the local cache (#438)
- gantry upload: send the main snapshot or a pull request's change set, or close a change set, and report the result (#437)
- Shared team views and groups: published ones merge into the local ones, a default view is read, and gantry team publish sends or removes one (#436)
- Upload payloads: the main snapshot and a pull request's change set, byte-stable from the index, with a guard proving they carry no source (#435)
- Team cache: the MCP server and gantry team status pull the team's open work into team-cache.db; hooks only read it (#434)
- gantry team login, link, status and logout: connect a checkout to a team server (#433)

## 0.2.0 - 2026-11-27

- Release: a @gantry/protocol tarball with its checksum beside the CLI tarball (#431)
- Protocol package: schemas, routes, parts upload format and a fake server for the team server API (#430)
- Describe languages, call levels, measured results and precise mode; bump to 0.2.0 (#427)
- Rust language pack: symbols, use trees, crates, calls at level 2 (#426)
- C# language pack: symbols, usings, projects, calls at level 2 (#425)
- Measure the Java and Python packs against SCIP truth (#424)
- Python calls: class calls, super(), overload stubs, re-exports and optional annotations (#423)
- Python language pack: symbols, imports, workspaces, calls at levels 2 and 3 (#422)
- Java calls: type arguments, callers outside methods, anonymous and enum-constant bodies (#421)
- Java language pack: symbols, imports, Maven and Gradle workspaces, calls (#419)
- Name the private test bed generically (#420)
- Precise mode: a SCIP index replaces inferred call and type edges (#417)
- Resolve calls from declared types in the engine; delete the Go resolver (#418)
- Remove what the cancelled features left on main (#416)
- Describe the current PR process in CLAUDE.md and spec section 19 (#415)
- Resolve calls by name for every pack language (#414)
- The table-usage view shows the query file a read or write is written in (#413)
- One language engine reads a pack per language; Go comes from a pack (#412)
- A read or write written in a query file is attributed to that file (#410)
- Trace follows a page in one repo to its handler and tables in another (#411)
- Imports through a tsconfig that a workspace package provides resolve without node_modules (#407)
- The review view draws the reachable tier as an outer ring and expands hubs (#409)
- Calls link to handlers in other repos of a workspace (#408)
- Each repo of a workspace heals on its own (#406)
- Calls whose URL is built from constants, enums or conditionals link to their handlers (#405)
- An import of a package a sibling repo publishes opens that repo's source (#404)
- The project map shows each repo of a workspace as a group (#403)
- Calls through wrapper functions link to their handlers (#402)
- Index a repo that has no workspace tool (#401)
- Duplicate warnings point to matches in sibling repos (#400)
- Calls through axios and ky instances link to their handlers (#399)
- Index a repo whose packages are linked only by tsconfig project references (#398)
- Format parser-check report tables (#397)
- Spike: tags.scm queries against ast-grep node-kind tables on five languages (#396)
- Imports through Vite or webpack aliases resolve to the right file (#394)
- Search, browse and the catalog cover every repo of a workspace (#395)
- Remove the recipe agent, its measurements and the cut milestones (#393)
- #214: List related repos once and index them together (#385)
- #368: A recipe can describe Go endpoints, tables, reads and writes (#389)
- #269: The tables, reads and writes of nine TypeScript data-access repos are labelled by hand (#387)
- #304: Pilot of the plan-estimates spike: 10 pull requests, 40 runs, with the method, scripts and pinned inputs (#390)
- #295: review, gantry_impact and the PR comment show the reachable tier and hubs (#391)
- #268: The path fallback of the label check does not apply to Go labels (#388)
- #294: A hub's consumers in the potential and reachable tiers are one entry, and the totals still count them (#384)
- #268: Routes and endpoints of the TypeScript framework cases are labelled by hand (#383)
- #367: Recipe check lists the nodes the index makes from a recipe (#382)
- #277: Each endpoint label of the three router cases carries the line of its registration, and the shortfall and site counts are written down (#381)
- #349: A renamed function re-attaches only within its kind family, and the in-place rename has a repeatable end-to-end run (#380)
- #293: The blast radius goes as far as the code reaches, in a third ranked tier (#375)
- #350: The re-measure report carries the fixed-recipe baseline, what changed and the first report's tables (#379)
- #372: A Go init function states when it runs, so its description is grounded by the fact sheet (#376)
- #282: The Action fails open, the comment has a committed snapshot, consumer caps are 10 (#377)
- #277: Four held-out Go repos are labelled by hand (chi, gin, net/http, sqlc) (#374)
- #349: A hand-picked entry follows a function renamed in place (#373)
- #348: The word startup is accepted in descriptions, so Go init functions are described (#371)
- #282: Every pull request gets one comment with its duplicates and blast radius (#370)
- #350: The recipe agent re-measured on the real engine: 2 of 12 repos at the Bar (#356)
- #361: The overlay survival script heals real labels with reattach (#364)
- #358: gantry init no longer holds the Go parser's trees until the end (#363)
- #360: PostToolUse re-resolves the edited files and their importers, not every file (#362)
- M17 is measured and reported (#359)
- #279: Spike: the release tarball installs on a GitHub runner; a 10,000-file index runs out of memory (#357)
- Feature slices come from groups (#355)
- Tables and their reads and writes come from recipes, for any ORM (#354)
- Rename, hide and group on the map and switch between saved views (#353)
- Routes and endpoints come from a recipe the index applies on every run (#352)
- The explorer e2e suite passes on main (#351)
- Explorer UI uses SmoothUI components and Hugeicons icons (#346)
- An edit that crosses a group boundary adds one warning line at Stop and pre-commit (#345)
- A hand-picked entry follows its function through a move (#344)
- Labels, hidden parts, groups and saved views are stored as selectors and applied when a view is built (#343)
- M12 is measured and reported: Go backends regression, 6 of 7 criteria met (#342)
- init, the explorer and init --estimate report the same counts (#341)
- Spike: how far a blast radius reaches, where hubs start and whether ranking finds what mattered (#339)
- Spike: how many hand-picked overlay entries survive renames and moves (#340)
- #264: M7 is measured and reported (#328)
- Describer review follow-ups: gate, catalog quoting, provenance wording, fallback return (#330)
- #223: Get duplicate warnings for Go functions (#335)
- Client calls and the handlers they reach are labelled by hand on pinned full-stack repos (#333)
- #285: Dismissals and saved positions live in overlay.db and survive an index rebuild (#337)
- Search Go functions by what they do (#336)
- #222: See who calls a Go function (#334)
- #221: Index a Go module's packages, files and functions (#332)
- Spike: one store with a repo column holds two related repos (go-with-changes) (#331)
- #245: Spike: the recipe agent writes recipes across 12 repos (2 of 12 at the Bar) (#327)
- Every indexed file and function says which language it is in (#329)
- Stable IDs name the repo the same way on every machine (#326)
- #246: Spike: generic helpers cover data access in any ORM (#325)
- #281: Each release has a tarball that installs the CLI with one command (#323)
- #198: A store from an older build is rebuilt, not upgraded (#324)
- #267: Public fixture for React Router, Fastify and Drizzle (#321)
- #262: Search ranks the same function first with and without embeddings (#322)
- #189: The index lives only in the plugin data directory (#319)
- #280: gantry duplicates prints the ranked duplicate groups, with --json, --since and --workspace (#320)
- #260: Pinned OSS evaluation corpus with clone, score and reference-recipe commands (#318)
- #261: review --json prints the same bytes on every run (#317)
- #258: pnpm check follows git ignore rules; mutation check runs on a temporary copy (#316)
- #259: Pin Node 26 and pnpm 10.31.0, and have pnpm check report a mismatch (#315)
- #257: README: say what hooks install and lookups write, drop the sign-off notes (#313)
- #256: Review plan: verification for every milestone and spike, fewer curation features (#312)
- #255: V2 plan: pinned evaluations, a fixed build order, no history sections (#311)
- #253: Plans name SmoothUI and Hugeicons as the explorer's UI kit (#254)
- V2 plan: agent-written recipes, committed and run like a workflow, any ORM (#251)
- #242: V2 plan: React Router and Fastify recipes first (#243)
- #238: Review plan for M16 to M20 (#239)
- V2 plan: make each path self-contained (#236)
- CONTRIBUTING: review process and CODEOWNERS (#237)
- V2 plan: reviewed, spiked and split into two paths (#234)
- #197: pnpm check passes on a fresh clone (#235)
- #195: Re-index stores built with an older index format (#196)
- #48: Views 7–11 (endpoints, page → API, API → tables, feature path, table usage) and M6 regression (#194)
- #47: Client-call matching and gantry_trace (page -> API -> table) (#193)
- #46: oRPC procedures and Drizzle table reads/writes adapters (#192)
- #150: Record the describer re-run and mark M2 and M5 done (#191)
- #45: Adapter framework plus TanStack Start server functions and Hono routes (#190)

## 0.1.0 - 2026-11-16

- First versioned release. The version now lives in the root `package.json` and is kept equal in `plugin/.claude-plugin/plugin.json` and the workspace packages, so `claude plugin update` picks up new builds (#187).
