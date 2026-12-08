# Accuracy baseline: root causes on tuning repos

Phase 0 exit gate of mission #188 (issue #195). Where the edges of precise mode (scored against the SCIP index) differ from the graph, and why. This page uses tuning repos only (`role: tuning`); no held-out repo was audited. Nothing was tuned and no code changed. The held-out numbers are in `docs/precise-proof.md`.

## How it was made

- `pnpm eval:precise --role tuning --only <repo> --runs 1 --audit 25 --report <file> --json <file>`, one repo at a time, from clones at the pinned SHAs (outside the repository), indexers as in the setup of `docs/precise-proof.md` (scip-typescript 0.6.2, scip-go 0.2.10, scip-java 0.12.3 on OpenJDK 21, scip-python 0.6.8, scip-dotnet 0.2.16, rust-analyzer 0.0.0 ab4c80c6aa).
- The run drew 25 false positives (a graph edge the index does not support) and 25 false negatives (a truth edge the graph lacks) per repo with a seeded generator, each with its error bucket. Each sampled edge was then opened at its `path:line` in the clone and read: the bucket was confirmed or corrected and a cause written down. The numbers below count the 25 + 25 edges per language.
- Bucket tables are the tool's own counts for the whole repo (first run). The verdict lines are mine; where the tool's bucket seems wrong, the corrected bucket is named.
- Note on counts: the tool's bucket table counts and the "N of M" in the audit sample headers differ for chi (table: 290 false positives, 31 false negatives; sample header: 25 of 152 and 25 of 31) and mini-redis (table: 11 false positives, 154 false negatives; sample header: 1 of 1 and 25 of 154). The table appears to count occurrences and the sample distinct edges; this was not investigated.

## Coverage of this audit

| Language   | Tuning repo | Result                                                                                       | Hand-checked edges                                                 |
| ---------- | ----------- | -------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| Go         | chi         | scored: recall 98.75%, precision 89.43%, file coverage 77.41%                                | 25 false positives + 25 false negatives                            |
| Python     | flask       | scored: recall 63.12%, precision 72.66%, file coverage 96.51%                                | 25 + 25                                                            |
| C#         | mediatr     | scored: recall 79.67%, precision 61.20%, file coverage 92.48%                                | 25 + 25                                                            |
| Rust       | mini-redis  | scored: recall 85.74%, precision 98.82%, file coverage 100.00%                               | 1 + 25 (the repo has only 1 sampled false positive: fewer than 25) |
| Java       | gson        | not scored: `scip-java` failed (exit 1) in 2 attempts                                        | 0                                                                  |
| TypeScript | zod         | not scored: the setup `pnpm install --frozen-lockfile --ignore-scripts` failed in 2 attempts | 0                                                                  |

- **gson (Java), unscored.** `scip-java index` runs the Maven build, which fails with `error: warnings found and -Werror specified` in `maven-compiler-plugin:3.16.0:compile` on project `gson` (reproduced by hand on a scratch copy; JDK 21). A JDK the build accepts was not installed here. Java has no tuning repo that scores, so the Java root causes are not measured by this page.
- **zod (TypeScript), unscored.** `package.json` has `"packageManager": "nub@0.8.3"`; `pnpm install` stops with `This project is configured to use nub`. The setup in `evals/precise/repos.json` is a pnpm command, so it fails; a fix needs a change to `evals/precise/repos.json` (out of scope here). TypeScript has no other tuning repo, so its root causes are not measured by this page.
- The first attempt ran all six tuning repos in one command and wrote no report because the zod setup aborted it; the five other repos were then run one by one (the second attempt for gson and zod is the hand reproduction above).

## Go (chi, 25 + 25 checked)

| Bucket             | False positives | False negatives | Share |
| ------------------ | --------------- | --------------- | ----- |
| stale-or-unindexed | 147             | 0               | 45.8% |
| missing-node       | 0               | 0               | 0.0%  |
| wrong-node         | 12              | 0               | 3.7%  |
| edge-kind          | 3               | 3               | 1.9%  |
| other              | 128             | 28              | 48.6% |

Top causes in the 25 + 25 checked edges:

1. **Struct field types, embedded types and type declarations are missing as edges (false negatives, 23 of 25).** The truth edge is real and the graph has none: 15 field types (`children [ntCatchAll + 1]nodes`, `MatchOne Pattern`, `tokens chan token`, ...), 5 embedded fields (`basicWriter`, `*DefaultLogFormatter`, `Routes`), 3 type declarations (`type endpoints map[methodTyp]*endpoint`, `type nodes []*node`). The other 2 are conversions `methodTyp(2 << n)` and `nodeTyp(t)`, which the graph has as `invoke` where the index has a type use (edge-kind confirmed).
2. **Calls on a `Router` interface value are real in the source but have no matching index edge (false positives, 16 of 25).** `r.Get(...)`, `r.Use`, `r.Route`, `r.Group`, `r.Head`, `r.Post`, `.NotFound` where `r` is a closure parameter of type `Router`, or the result of `r.With(...)`. The graph edge to `Router.<method>` is correct; the index has no edge at the line, cause not determined from the source. One of the 16 is a true false positive: `mux_test.go:348` `sr1.Use(...)` where `sr1 := NewRouter()` is a `*Mux`, so the target should be `Mux.Use`, not `Router.Use` (bucket corrected from `other` to `wrong-node`). `mux_test.go:538` (`r.With(mw).Group`, tool bucket `wrong-node`) is correct: `With` returns `Router`; corrected to `other`.
3. **The nested module `_examples/rest` (its own `go.mod`) is not in the index (false positives, 7 of 25).** All 7 edges are real references (`r.Delete("/", DeleteArticle)`, `*Article`, `&ArticleRequest{...}`), bucket `stale-or-unindexed` confirmed: the file is not in the SCIP index.

Also: 2 real interface-method calls (`encoder.Reset(w)` on `ioResetterWriter`, `l.Logger.Print` on `LoggerInterface`), same cause as 2.

## Python (flask, 25 + 25 checked)

| Bucket             | False positives | False negatives | Share |
| ------------------ | --------------- | --------------- | ----- |
| stale-or-unindexed | 0               | 0               | 0.0%  |
| missing-node       | 0               | 61              | 10.5% |
| wrong-node         | 108             | 49              | 27.0% |
| edge-kind          | 3               | 7               | 1.7%  |
| other              | 117             | 237             | 60.8% |

Top causes in the 25 + 25 checked edges:

1. **Attribute access on `self` or an instance becomes a `type` edge to the owning class (false positives, 13 of 25).** `self._static_url_path = value`, `self.name = name`, `request.json_module = app.json`, `cli = self.app.cli`, `defaults = dict(self.default_config)`: the line does not name the class, and the edge goes from the method to `Scaffold`, `Request`, `App`, `Blueprint`. Not a reference to the class (graph wrong; the tool's `other` is confirmed).
2. **Decorator and overload lines make a method point at itself (false positives, 9 of 25).** `def locate_app(` under `@t.overload` (`cli.py:236`, `:241`), `def app_template_global(` (setupmethod/overload), `def static_folder(...)` under `@static_folder.setter`, `ConfigAttribute.__get__` overloads: the graph has `X -> X (invoke)` at the `def` line. The edge is not a call (graph wrong; `wrong-node` bucket confirmed).
3. **Import, decorator, base-class and class-attribute references are missing (false negatives, 21 of 25).** The truth edge is real: 6 `from .x import Y` lines, 5 decorator uses (`@setupmethod`, `@login_required`), 4 base classes (`class TagDict(JSONTag)`), 4 class attributes (`null_session_class = NullSession`, `response_class: type[Response] = Response`), plus `click.make_pass_decorator(ScriptInfo, ...)` and a `def template_filter(` overload edge on the wrong source (`wrong-node`). The remaining 4 are `missing-node` (confirmed): the target is `ProxyMixin#_get_current_object()` or `FlaskProxy#` of `flask/globals.py`, which the graph has no node for.

Also: `request: Request` and `session: SessionMixin` annotations (`app.py:566`, `sessions.py:233`) are real references the graph has and the index lacks; `type=CertParamType()` at module level (`cli.py:886`) is a real call (the graph attributes it to the file).

## C# (mediatr, 25 + 25 checked)

| Bucket             | False positives | False negatives | Share |
| ------------------ | --------------- | --------------- | ----- |
| stale-or-unindexed | 1113            | 442             | 76.7% |
| missing-node       | 0               | 9               | 0.4%  |
| wrong-node         | 66              | 20              | 4.2%  |
| edge-kind          | 41              | 0               | 2.0%  |
| other              | 226             | 111             | 16.6% |

Top causes in the 25 + 25 checked edges (all but one of the 50 sit in `test/` or `samples/`):

1. **Type arguments, base lists, field types and `where` constraints are missing as edges (false negatives, 23 of 25).** Truth edges are real: 12 type arguments in a base list (`IStep<BStep7>`, `IRequestHandler<Ping, Pong>`), 6 field or property types (`private readonly Logger _output;`), 3 `where` constraints (`where TRequest : Ping`), 1 base class (`PingResourceTimeout : PingResource`), 1 qualified `new MediatR.Tests.StreamPipelineTests.Logger()`. Bucket `stale-or-unindexed` for 20 of them (the tool's bucket for an edge whose file the index has no document for: the report lists 160 documents of 173 files); the other 3 are `other`. Bucket confirmed.
2. **Member access on a field or variable becomes a `type` edge to the enclosing class or to the variable's type (false positives, 20 of 25).** `_output.Messages.Add("Handler")` gives `Handle -> <the class that declares _output>`; `output.Messages.ShouldBe(...)` gives `-> Logger`; `_dependency.Called` gives `-> SendTests.Dependency`; a constructor body `_output = output;` gives `OuterBehavior.OuterBehavior -> OuterBehavior`. The class is not named on the line (graph edge not supported by the source; bucket `stale-or-unindexed` confirmed as unindexed, since the index has no document there, but the edges would also be wrong in an indexed file).
3. **Real references in unindexed files, or the wrong target (false positives, 5 of 25).** Real by name: `MediatRServiceCollectionExtensions.LicenseChecked = false;`, `GetService<CallLog>()` and `InNamespaceOf<Ping>()` (3). Wrong target (2): `new Pong { ... }` at `Handlers.cs:121` has the edge `-> Ping` (`Pong` is on the line; confirmed false positive), and `GetService<IStreamRequestHandler<PublicZing, Zong>>()` gives `-> BaseAssemblyResolutionTests` (the class is not on the line; bucket `wrong-node` confirmed).

Also: `BuildInfo` calling `GetBuildDate()` from a property initializer and `StashBoxServiceProviderFixture` calling `AddMediatR(...)` from a lambda are real calls whose source symbol differs in the graph (`wrong-node`, confirmed).

## Rust (mini-redis, 1 + 25 checked)

The repo has 1 false positive in the sample (fewer than 25: the tool's header says "1 of 1"; its table counts 11).

| Bucket             | False positives | False negatives | Share  |
| ------------------ | --------------- | --------------- | ------ |
| stale-or-unindexed | 0               | 0               | 0.0%   |
| missing-node       | 0               | 0               | 0.0%   |
| wrong-node         | 0               | 0               | 0.0%   |
| edge-kind          | 0               | 0               | 0.0%   |
| other              | 11              | 154             | 100.0% |

Top causes in the 1 + 25 checked edges:

1. **`use` declarations give no edge (false negatives, 12 of 25).** `use crate::{Command, Connection, Db, Frame, Shutdown};`, `pub use publish::Publish;`, `use db::Db;`. The truth edge is real (the index records the import occurrence); the graph has none.
2. **`impl` blocks give no edge to the type (false negatives, 9 of 25).** `impl Frame {`, `impl Get {`, `impl PartialEq<&str> for Frame {`, `impl fmt::Display for ParseError {`, `impl From<FromUtf8Error> for Error {`.
3. **Struct and enum field types give no edge (false negatives, 4 of 25).** `connection: Connection,`, `inner: crate::clients::Subscriber,`, `Other(crate::Error),`.

The one false positive, `Command::Ping { msg } =>` in `main` (`src/bin/cli.rs:90`), is a real reference to the enum `Command` in a pattern; the graph is correct and the index has no edge there.

## Java and TypeScript

Not measured: no tuning repo of either language could be scored (see "Coverage of this audit"). The bucket tables and top causes of these two languages are open until `gson` builds under a JDK its `-Werror` accepts and `zod` has a setup that works without `nub`; held-out repos were not used instead.

## Reading across languages

- Most false negatives in all four measured languages are references the graph does not model: type use in fields, base lists, type arguments and constraints, imports, `impl` blocks, decorators. The truth edge is always real in the 100 checked edges (0 truth edges were wrong).
- Most false positives are one of three things: edges to the owning class from attribute or member access (Python, C#), edges that are not calls on `def` lines (Python), and real references the index does not report (Go interface calls, Rust patterns, unindexed files). Only a minority of the 76 checked false positives are wrong edges in the graph: 1 in Go (`Router.Use` for a `*Mux`), 22 in Python (13 + 9), 22 in C# (20 + 2 wrong targets).
