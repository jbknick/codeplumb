# Changelog

One section per release, newest first. Written by `pnpm release`.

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
