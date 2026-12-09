# Accuracy baseline: root causes on tuning repos

Phase 0 exit gate of mission #188 (issue #195). Where the edges of precise mode (scored against the SCIP index) differ from the graph, and why. This page uses tuning repos only (`role: tuning`); no held-out repo was audited. Nothing was tuned and no code changed under `packages/` or `scripts/`; the only change to the corpus is to two tuning entries of `evals/precise/repos.json` (see "Changes to the tuning repos"). The held-out numbers are in `docs/precise-proof.md`.

## How it was made

- `pnpm eval:precise --role tuning --only <repo> --runs 1 --audit 25 --report <file> --json <file>`, one repo at a time, from clones at the pinned SHAs (outside the repository), indexers as in the setup of `docs/precise-proof.md` (scip-typescript 0.6.2, scip-go 0.2.10, scip-java 0.12.3 on OpenJDK 21 (`JAVA_HOME` of Homebrew `openjdk@21`), scip-python 0.6.8, scip-dotnet 0.2.16, rust-analyzer 0.0.0 ab4c80c6aa).
- The run drew 25 false positives (a graph edge the index does not support) and 25 false negatives (a truth edge the graph lacks) per repo with a seeded generator, each with its error bucket. Each sampled edge was then opened at its `path:line` in the clone and read: the bucket was confirmed or corrected and a cause written down. The numbers below count the 25 + 25 edges per language.
- Bucket tables are the tool's own counts for the whole repo (first run). The verdict lines are mine; where the tool's bucket seems wrong, the corrected bucket is named.
- Note on counts: the tool's bucket table counts and the "N of M" in the audit sample headers differ for chi (table: 290 false positives, 31 false negatives; sample header: 25 of 152 and 25 of 31), mini-redis (table: 11 false positives, 154 false negatives; sample header: 1 of 1 and 25 of 154), gson (table: 20768 false positives, 19754 false negatives; sample: 25 of 13433 and 25 of 19754) and class-validator (table: 33 false positives, 471 false negatives; sample: 18 of 18 and 25 of 471). The table appears to count occurrences and the sample distinct edges; this was not investigated.

## Coverage of this audit

| Language   | Tuning repo | Result                                                                                       | Hand-checked edges                                                 |
| ---------- | ----------- | -------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| Go         | chi         | scored: recall 98.75%, precision 89.43%, file coverage 77.41%                                | 25 false positives + 25 false negatives                            |
| Python     | flask       | scored: recall 63.12%, precision 72.66%, file coverage 96.51%                                | 25 + 25                                                            |
| C#         | mediatr     | scored: recall 79.67%, precision 61.20%, file coverage 92.48%                                | 25 + 25                                                            |
| Rust       | mini-redis  | scored: recall 85.74%, precision 98.82%, file coverage 100.00%                               | 1 + 25 (the repo has only 1 sampled false positive: fewer than 25) |
| Java       | gson        | scored: recall 12.93%, precision 12.38%, file coverage 96.75%                                | 25 + 25                                                            |
| TypeScript | class-validator | scored: recall 73.34%, precision 97.51%, file coverage 77.27%                            | 18 + 25 (the repo has only 18 sampled false positives: fewer than 25) |

- Each language's row is one run (`--runs 1`), one attempt, no cap hit: gson took 49.9 s in all (indexer 25.5 s, `init` 37.1 s, peak 1274 MB), class-validator 24 s (indexer 0.6 s, `init` 1.4 s, peak 256 MB).
- The first pass of this page could not score gson or zod; both were handled in this PR, see below.

### Changes to the tuning repos

- **gson (Java): setup added, same SHA `b222bd63834fe33649c621ecf25b8b1d1f9b0640`.** `scip-java index` runs the Maven build, which stopped with `error: warnings found and -Werror specified` (`maven-compiler-plugin` with `<failOnWarning>true</failOnWarning>` in the root `pom.xml`) on JDK 21. `evals/precise/repos.json` now has the setup `sed -i.bak 's#<failOnWarning>true</failOnWarning>#<failOnWarning>false</failOnWarning>#' pom.xml`, which runs in the scratch copy (the clone is untouched). The build then succeeds (about 43 s) and the index is built from the same sources.
- **zod (TypeScript): replaced by `typestack/class-validator`, SHA `2e1a5c27dbd65b80e27fe96b49bd6e6641fa3603`** (MIT, 176 `.ts` files tracked, `package-lock.json` pinned; setup `npm ci --ignore-scripts`, which keeps the lockfile frozen). zod could not be installed from its pinned lockfile: `package.json` has `"packageManager": "nub@0.8.3"`, which `pnpm` refuses (and `nub` is not on npm); with `--config.package-manager-strict=false` and a `pnpm-workspace.yaml` made by hand the install still stopped with `ERR_PNPM_LOCKFILE_MISSING_DEPENDENCY: no entry for 'zod@4.6.7'`, because the lockfile was written by `nub` with workspace peer suffixes that `pnpm` cannot read. The only other option, `--no-frozen-lockfile`, would leave the lockfile unpinned, so zod was dropped. TypeScript still has exactly one tuning repo. `typestack/class-validator` was not in `evals/` or `fixtures/` (the string `ky`, a dependency name in a fixture manifest, is not a repo).
- The class-validator run needed `npm_config_cache` pointed at a scratch folder, because `~/.npm` has root-owned files here (`npm ci` failed with `EACCES` before); this is the machine's, not the repo's. The indexer was scip-typescript 0.6.2 through `CODEPLUMB_SCIP_TS`; the first attempt (22 s) set `CODEPLUMB_SCIP_TYPESCRIPT`, which the tool does not read, so it ran without an indexer and was discarded; the run reported is the second attempt.
- Held-out repos were not used or audited. `docs/SPEC.md` section 13 still lists `colinhacks/zod` among the tuning repos; it was not edited by this change (flagged in the PR).
- The 40 files of class-validator that have no document (file coverage 77.27%) are exactly the 40 tracked `.ts` files under `test/`, `sample/` and `*.spec.ts`, which its `tsconfig.json` excludes.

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

## Java (gson, 25 + 25 checked)

| Bucket             | False positives | False negatives | Share |
| ------------------ | --------------- | --------------- | ----- |
| stale-or-unindexed | 0               | 0               | 0.0%  |
| missing-node       | 0               | 5834            | 14.4% |
| wrong-node         | 18578           | 8581            | 67.0% |
| edge-kind          | 23              | 28              | 0.1%  |
| other              | 2167            | 5311            | 18.5% |

Of the 25 false positives, 22 are real references (the graph is correct, the index has no edge with that source and target) and 3 are wrong edges. All 25 false negatives are real references (0 wrong truth edges). No bucket was changed: `wrong-node` and `missing-node` stand, as they name a mismatch of node, not a wrong edge.

Top causes in the 25 + 25 checked edges (the false-positive counts below add up to 25 with the 3 wrong edges):

1. **Type uses are missing as edges, or sit on another source node (false negatives, 10 of 25; false positives, 6 of 25).** Real false negatives: a cast `(TypeAdapter<T>)`, a parameter type `write(JsonWriter out, ...)`, declared types (`JsonObject obj = ...`, `Gson gson =`), `MalformedJsonException.class`, `JsonPrimitive.FALSE`, `SubSerializer.NAME`, `new JsonReader(...)`, `new Truck()` and the import `import com.google.gson.JsonElement;`. Buckets: 7 `wrong-node`, 3 `other`. Real false positives of the same shape: `read(JsonReader in)`, `Streams.write(tree, out)`, `CustomMapInterface.class`, `Gson gson = createGson(...)`, `new TypeToken<...>() {}`, the enum constant `ToNumberPolicy.LAZILY_PARSED_NUMBER.readNumber(...)`.
2. **Method calls with no matching graph edge (false negatives, 9 of 25; false positives, 6 of 25).** The call is real in the source (`json.get(...)`, `jsonWriter.isHtmlSafe()`, `gsonWithVersion(1.3)`, `gson.toJson(...)`, `reader.getPath()`, `makeOneofNameToOneofDescriptor(descriptor)`). Three false negatives are `missing-node`, and each target is a method with a sibling or a supertype: `JsonStreamParser#hasNext()` implements `Iterator`, `JsonWriter#close()` implements `Closeable`, `JsonTreeReader#getPath(+1)` is the private overload `getPath(boolean)` next to `getPath()`; the graph names overloads `~2`, `~3` and whether the matcher pairs them with the SCIP descriptors was not investigated. The false positives are calls on `gson.fromJson(json, Number.class)`, `gson.toJson(date)`, `JsonParser.parseString(...)`, `Streams.parse(in)` (in an anonymous class, source `RuntimeTypeAdapterFactory.create.$1.read`), `objectConstructor.construct()` (in a lambda) and `factory.create(...)` (a field of an inner interface); the cause in the index was not determined from the source.
3. **Constructor calls, `new X(...)` (false negatives, 6 of 25; false positives, 10 of 25).** The 6 truth edges go to the SCIP symbol ``X#`<init>`().`` (`Gson`, `GsonBuilder` twice, `JsonReader` twice, `JsonPrimitive`), all `missing-node`: the graph has no node under that symbol, and its own constructor nodes are named `X.X` (`docs/SPEC.md`, Java kinds). The 10 false positives are real constructor lines whose graph edge goes to `X.X` (`new JsonTreeReader(element)`, `new GsonBuilder()` twice, `new JsonPrimitive("closed")`, `new JsonIOException(e)`) or to the class as a type (`new JsonReader(...)` three times, `new ClassWithBaseCollectionField(...)`); one line, `MapAsArrayTypeAdapterTest.java:65`, is both: a `wrong-node` false positive to `GsonBuilder.GsonBuilder` and a `missing-node` false negative to `GsonBuilder#<init>()`, so the same call is matched on neither side.

Wrong edges (3 of the 25 false positives): `gson.toJsonTree(sub)` (`InheritanceTest.java:104`), `gson.toJsonTree(emptyMap, ...)` (`DefaultMapJsonSerializerTest.java:39`) and `gson.toJson(objToSerialize, typeOfSrc)` (`ParameterizedTypesTest.java:283`) have an edge to the enclosing test class, which the line does not name (`gson` is a field). Buckets `wrong-node` (2) and `other` (1) confirmed.

## TypeScript (class-validator, 18 + 25 checked)

The repo has 18 false positives in the sample (fewer than 25: the tool's header says "18 of 18"; its table counts 33).

| Bucket             | False positives | False negatives | Share |
| ------------------ | --------------- | --------------- | ----- |
| stale-or-unindexed | 0               | 0               | 0.0%  |
| missing-node       | 0               | 21              | 4.2%  |
| wrong-node         | 15              | 6               | 4.2%  |
| edge-kind          | 0               | 1               | 0.2%  |
| other              | 18              | 443             | 91.5% |

Of the 18 false positives, 12 are real references and 6 are wrong edges. All 25 false negatives are real. Buckets were not changed.

Top causes in the 18 + 25 checked edges:

1. **Imports give no edge (false negatives, 22 of 25).** The line is an `import { ... } from '...'`: 15 import a value (`ValidateBy` 10, `buildMessage` 3, `isISO8601`, `isLatLong`) and 7 a type (`ValidationOptions` 4, `ConstraintMetadata`, `ValidationMetadataArgs`, `ValidationMetadata`). All `other`: no bucket fits an edge kind the graph does not model. The other 3: two overload signatures (`Matches(..., validationOptions?: ValidationOptions)` and `Promise<ValidationError[]>;`, `other`) and the getter `customValidatorMetadata.instance` (`missing-node`: the index symbol is `ConstraintMetadata#`<get>instance`().`, so a getter has no graph node under that symbol).
2. **Member access through `this` or a property becomes a type edge to a class the line does not name (false positives, 6 of 18, wrong edges).** `customValidatorMetadata.instance.defaultMessage` and `.instance.validate(...)` give `-> ValidatorConstraintInterface` (the type of the getter, inferred); `this.validatorOptions?.enableDebugMessages` and `this.validatorOptions.validationError` give `-> ValidatorOptions`; `getFromContainer<...>(this.target)` gives `-> ConstraintMetadata` and `!!this.validationMetadatas.size` gives `-> MetadataStorage` (the enclosing class). Buckets: 4 `other`, 2 `wrong-node`; confirmed.
3. **Real references of getters, accessors and arguments with no matching index edge (false positives, 12 of 18).** Getters: `customConstraintMetadata.instance` (twice), `this.metadataStorage.hasValidationMetaData`, `get instance(): ValidatorConstraintInterface` and the call `getFromContainer<...>(...)` inside it (5; the graph names the getter `instance`, the index `<get>instance`). A class passed as a value, `getFromContainer(Validator)` (3). Also a call in a field initializer (`private metadataStorage = getMetadataStorage();`, source is the file), `class CustomConstraint implements ValidatorConstraintInterface` (a class expression), `matches(...)` in an arrow function in an object literal, and `ValidationTypes.IS_DEFINED` (4).

## Reading across languages

- Most false negatives in all six languages are references the graph does not model or matches under another node: type use in fields, base lists, type arguments and constraints, imports (all but 3 of the 25 in class-validator), `impl` blocks, decorators, and in Java constructors (`<init>` against `X.X`) and overridden or overloaded methods. The truth edge is always real in the 150 checked edges (0 truth edges were wrong).
- Most false positives are one of three things: edges to the owning class or the declared type from attribute or member access (Python, C#, Java, TypeScript), edges that are not calls on `def` lines (Python), and real references the index does not report or matches under another node (Go interface calls, Rust patterns, unindexed files, Java constructors and overloads, TypeScript getters). Only a minority of the 119 checked false positives are wrong edges in the graph: 1 in Go (`Router.Use` for a `*Mux`), 22 in Python (13 + 9), 22 in C# (20 + 2 wrong targets), 3 in Java, 6 in TypeScript (54 in all).
