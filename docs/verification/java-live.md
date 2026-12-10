# Java live proof

Run on 2026-12-10 on an arm64 macOS machine (no sudo), against the built CLI (`pnpm build`, `plugin/dist/cli.js`), with `fixtures/java-basic` as committed. Everything below was run; the outputs are copied from the runs.

## Toolchain

| Tool      | Version                                   | How                                                                                                                                                                                               |
| --------- | ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| JDK       | Temurin 21.0.13 (`java -version` says 21) | `curl -fL -o jdk.tgz 'https://api.adoptium.net/v3/binary/latest/21/ga/mac/aarch64/jdk/hotspot/normal/eclipse'`, untar, `export JAVA_HOME=<dir>/jdk-21*/Contents/Home PATH="$JAVA_HOME/bin:$PATH"` |
| Maven     | 3 (Homebrew `mvn`)                        | `brew install maven`                                                                                                                                                                              |
| scip-java | 0.12.3                                    | `coursier launch com.sourcegraph:scip-java_2.13:0.12.3 -- "$@"` in a one-line `scip-java` wrapper on `PATH`, or `CODEPLUMB_SCIP_JAVA=<wrapper>`                                                   |

Use JDK 21: `docs/INSTALL.md` records that JDK 27 broke a Maven build. The JDK, Maven and scip-java are never committed.

## The fixture builds as committed

Before this change `fixtures/java-basic` did not build: `core/pom.xml` had `junit-jupiter` with no version, there was no `maven.compiler.release` (the default source level 8 cannot compile the `Person` record). The poms now pin junit-jupiter 5.10.2 and set `maven.compiler.release` to 21 in the parent pom; `core/target/classes/.../Stale.java` is kept (the indexer skips build output).

```sh
cp -R fixtures/java-basic <tmp>/java-basic && mvn -q -f <tmp>/java-basic compile   # exit 0, no output
```

`fixtures/scip/java-basic.scip` was regenerated from the unedited fixture with the command in `fixtures/scip/README.md`. `pnpm exec vitest run packages/core/src/scip` stays green with the old expectations (143 passed, 1 todo): the edges of `PreciseShapes.java` did not change.

## Live run

```sh
pnpm build
pnpm exec tsx scripts/fixture-repo.ts java-basic <tmp>/repo      # a git repo with one commit
export HOME=$(mktemp -d); unset CODEX_HOME COPILOT_HOME XDG_CONFIG_HOME
cd <tmp>/repo && node <worktree>/plugin/dist/cli.js init
```

Summary (needs the JDK on `PATH`/`JAVA_HOME` and `scip-java`):

```text
Inferred 2 rules (2 high-confidence). Review: codeplumb rules
Indexed 12 files in 7896 ms
  symbols:       44
  function-like: 27
  edges:         91
  unresolved:    0
  parse errors:  0
  scip:          11 documents, 33 edges, 99 unmapped, 9 other references, 0 stale, 3 member references, 99 external, 0 unmodeled
  precise:       java ok (7602 ms)
```

`node plugin/dist/cli.js index --dump` has 91 edges: 33 with `source: "scip"` and `confidence: "high"`, 58 inferred `high`. Sample edges between Java files:

```json
{ "src": "sym:repo:app/src/main/java/com/acme/app/App.java#App.App", "dst": "sym:repo:core/src/main/java/com/acme/core/Greeter.java#Greeter", "kind": "references_type", "confidence": "high", "evidence": ["app/src/main/java/com/acme/app/App.java:12"], "source": "scip" }
{ "src": "sym:repo:app/src/main/java/com/acme/app/App.java#App.run", "dst": "sym:repo:core/src/main/java/com/acme/core/Greeter.java#Greeter.greet", "kind": "calls", "confidence": "high", "evidence": ["app/src/main/java/com/acme/app/App.java:17"], "source": "scip" }
{ "src": "sym:repo:app/src/main/java/com/acme/app/Main.java#Main.main", "dst": "sym:repo:core/src/main/java/com/acme/core/LoudGreeter.java#LoudGreeter", "kind": "calls", "confidence": "high", "evidence": ["app/src/main/java/com/acme/app/Main.java:7"], "source": "scip" }
```

## What the indexer wrote into the tree

`scip-java index` runs `mvn -Dmaven.compiler.useIncrementalCompilation=false ... --batch-mode clean verify -DskipTests` in the repo root. In the temp repo, `git status` after `init` showed:

- `D core/target/classes/com/acme/core/Stale.java`: the `clean` goal deleted a tracked file under `target/`.
- Untracked `target/`, `app/target/`, `core/target/` content (`*.class`, `core-1.0.jar`, `maven-archiver/`, `test-classes/`).
- Untracked `.codeplumb/` with `rules.json`, which CodePlumb itself writes (`init` inference).

Nothing else under the tree changed. A second `index --dump` indexed 11 files (Stale.java was gone) and took about 29 s because Maven builds again. `CODEPLUMB_SCIP_JAVA` pointing at a wrapper works (`docs/INSTALL.md`).

A failed build leaves an empty `java.log`: with a test file that did not compile, the run printed `precise: java failed (32012 ms)` and `<data>/scip/<repo>/java.log` was 0 bytes, because Maven prints its errors on stdout and CodePlumb keeps only stderr. The cause was found by running `scip-java index` by hand. The graph then keeps inferred edges (no `scip` edges).

## Re-checks on the same repo

All through the built CLI, with the temp HOME above. `check` is `node plugin/dist/cli.js check`; Stop is `hook post-tool-use` for each edited file followed by `hook stop`, both with JSON on stdin (the duplicate runs waited 4 s between them).

### #239 ArchUnit import with precise edges present

`app/src/test/java/com/acme/app/ArchitectureTest.java` uses real ArchUnit 1.3.0 (`app/pom.xml` test dependency, added in the temp repo only): a `layeredArchitecture()` chain with layers `App` (`com.acme.app..`) and `Core` (`com.acme.core..`), `whereLayer("App").mayNotBeAccessedByAnyLayer()`, `whereLayer("Core").mayOnlyBeAccessedByLayers("App")`, plus one `noClasses()` rule.

```text
$ codeplumb rules import --from archunit
app/src/test/java/com/acme/app/ArchitectureTest.java (archunit): 2 groups
~ app (imported:archunit)
~ core (imported:archunit)
warning: not imported: app/src/test/java/com/acme/app/ArchitectureTest.java:10
Imported 2 groups. Review: codeplumb rules
```

(Line 10 in the first, stub-only version of the file; with the real imports and `consideringAllDependencies()` the `noClasses()` rule is on line 14.) `rules.json` then had `app` (`**/com/acme/app/**`, `mayUse: null`) and `core` (`**/com/acme/core/**`, `mayUse: []`), both `imported:archunit`, `approved: true`. A second `--dry-run` says `0 groups would change`. With this file in the tree, `precise: java ok` still held and the scip edges were unchanged (33). The first version of the test file did not compile (stub calls, no ArchUnit on the class path) and made scip-java fail; ArchUnit is a test-scope dependency, so a repo using it builds under `scip-java`.

### #238

The import of eslint-plugin-boundaries, dependency-cruiser and Nx rules has no Java part; nothing to run.

### #233 Java suppressions

Base: `Main.java` committed with `@SuppressWarnings("unused")`.

| Turn edit                                          | Stop                                                                                           | `check`                                                             |
| -------------------------------------------------- | ---------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| `@SuppressWarnings("rawtypes")` on `App`           | `block`: `added suppression at app/src/main/java/com/acme/app/App.java:8: @SuppressWarnings`   | `App.java:8: [suppression] added suppression ... @SuppressWarnings` |
| `@Disabled` on a `StringsTest` method              | `block`: `added suppression at core/src/test/java/com/acme/core/StringsTest.java:4: @Disabled` | same finding, `[suppression]`                                       |
| `@Ignore` on a `StringsTest` method                | `block`: `... StringsTest.java:4: @Ignore`                                                     | same finding                                                        |
| a comment line above `Main` (base already has one) | no output                                                                                      | `no findings in 1 file(s)`                                          |
| `StringsTest.java` deleted                         | `block`: `weakened core/src/test/java/com/acme/core/StringsTest.java: test file deleted`       | `StringsTest.java:1: [suppression] weakened ...: test file deleted` |

### Boundary crossing and duplicate on Java files

- Crossing: new `core/.../Backdoor.java` importing `com.acme.app.App` and calling `app.run("x")`. Stop: `block`, `CodePlumb: Backdoor.via (core/src/main/java/com/acme/core/Backdoor.java:6) in group `Core`uses App.run (app/src/main/java/com/acme/app/App.java:16) in group`App`, which `Core` does not list.` `check`: the same as a `[boundary]` finding.
- Duplicate: `Tally.collect` (a 15-line method) committed in `core`; a copy in new `app/.../Collector.java`. Stop: `block`, `Collector.collect (...:7) looks like Tally.collect in core/src/main/java/com/acme/core/Tally.java:7 [exact 1.00]. Reuse it instead of adding a copy`. `check`: the same as `[duplicate]`. A one-line method (`Strings.shout` copied) is not reported, and a file deleted and then recreated within one working layer with the same content is not either (its old working-layer symbols act as the baseline): use a new file name when you try this.

### Go and Rust suppression patterns (same session)

Fixtures `go-basic` and `rust-basic` through `fixture-repo.ts`, `init`, then the same Stop and `check` runs (Go: scip-go is not installed, `precise: go missing`, which the suppression check does not need; Rust: `precise: rust ok`).

| Language | Edit                                              | Stop and `check`                                                    |
| -------- | ------------------------------------------------- | ------------------------------------------------------------------- |
| Go       | `//nolint:gocyclo` above `Slugify` in `slug.go`   | `added suppression at internal/text/slug.go:6: //nolint`            |
| Go       | `t.Skip("flaky")` in `store_test.go`              | `added suppression at internal/store/store_test.go:6: t.Skip(`      |
| Go       | `store_test.go` deleted                           | `weakened internal/store/store_test.go: test file deleted`          |
| Go       | a comment line in `slug.go`                       | nothing, `no findings`                                              |
| Rust     | `#[allow(dead_code)]` above `clamp` in `util.rs`  | `added suppression at crates/core/src/util.rs:1: #[allow(`          |
| Rust     | `#[ignore]` on the test in `tests/report_test.rs` | `added suppression at crates/app/tests/report_test.rs:4: #[ignore]` |
| Rust     | `tests/report_test.rs` deleted                    | `weakened crates/app/tests/report_test.rs: test file deleted`       |
| Rust     | a comment line in `util.rs`                       | nothing, `no findings`                                              |

The Rust `init` also left untracked `Cargo.lock` and `target/` in the temp repo (cargo / rust-analyzer).

## Which checks need a JDK

- `precise: java ok`, the `scip`/`high` Java edges and the fixture build: yes (JDK 21, Maven or Gradle, `scip-java`).
- `rules import --from archunit`, the suppression, boundary and duplicate checks, Stop and `check`: no. They read source text and the tree-sitter index only; the Go run above had `precise: go missing` and gave the same findings. Without a JDK a Java repo keeps inferred edges (not run here).
