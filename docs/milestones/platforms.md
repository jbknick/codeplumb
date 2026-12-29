# Platforms: Linux musl and Windows arm64 (issue #23)

Closes the two bullets "Windows arm64 (no ast-grep prebuild)" and "Linux musl" that the V2 plan listed as still unverified. Linux musl was run in Docker. Windows arm64 was not run: no machine was available, and everything said about it comes from npm registry metadata and the published tarballs.

## Linux musl (Alpine), run in Docker

- Script: `scripts/platform-musl.sh` (`pnpm build && pnpm release:pack`, then `scripts/platform-musl.sh`). It mounts `dist/` and `fixtures/` read-only, so nothing is written to the clone.
- Image: `node:26-alpine`, index digest `sha256:454d0b047f8c94058fee4e5c4c05c6ff84eb61989321c334cbb6f343f295a9eb` (Node v26.14.0, Alpine 3.25.0, musl libc). Both platforms pull from that one index: `--platform linux/arm64` and `--platform linux/amd64`.
- Tarball: `dist/codeplumb-npm-0.10.0.tgz` (the `npx codeplumb` package), sha256 `fc3136324ff426929389040fc80c8945470f6e92631af96b05044ff8b70b76d6`, built from `main` at `aa25f13f` (v0.10.0). Installed with `npm install <tgz>`; the CLI then installs its native packages on first run from the lockfile in the tarball (`deps/core/package-lock.json`).
- Date of the run: 2026-12-08. Host: macOS on Apple silicon (the amd64 run is emulated).

### Native packages (step 1 of the script)

The pinned versions of `deps/core/package.json` are installed with `npm install --ignore-scripts` (so nothing compiles) and each one is loaded and used once.

| Package (pinned)                                                                                          | linux/arm64 musl | linux/amd64 musl | What loaded                                                                                                                                                |
| --------------------------------------------------------------------------------------------------------- | ---------------- | ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `better-sqlite3` 13.1.1                                                                                   | loads            | loads            | its own `prebuilds/linuxmusl-<arch>.node` (SQLite 3.54.1)                                                                                                  |
| `sqlite-vec` 0.1.9                                                                                        | does not load    | does not load    | `sqlite-vec-linux-<arch>/vec0.so` is a glibc build (`ldd`: needs `ld-linux-aarch64.so.1` / `__memcpy_chk`, `__fread_chk`); the package has no musl variant |
| `@ast-grep/napi` 0.51.3                                                                                   | loads            | loads            | `@ast-grep/napi-linux-<arch>-musl`                                                                                                                         |
| `@ast-grep/lang-go` 0.0.6, `lang-java` 0.0.7, `lang-python` 0.0.6, `lang-csharp` 0.0.6, `lang-rust` 0.0.7 | load, parse      | load, parse      | `parser.so` from `prebuild-Linux-<ARM64\|X64>`; the packages ship no musl-named directory, and the glibc-named parser loads on musl                        |
| `oxc-parser` 0.158.0                                                                                      | loads            | loads            | `@oxc-parser/binding-linux-<arch>-musl`                                                                                                                    |
| `oxc-resolver` 11.24.2                                                                                    | loads            | loads            | `@oxc-resolver/binding-linux-<arch>-musl`                                                                                                                  |

`sqlite-vec` failing is not fatal: `loadVec` (`core/src/embed/vec.ts`) returns false, `meta.vec_available` is not set, and the vector tiers of duplicate detection and semantic search are unavailable (SPEC section 2). Keyword search, the graph and the structural duplicate tiers work.

### `codeplumb init` on the fixtures (steps 2 and 3)

Step 3 uses the same image after `apk add python3 make g++ git`. Each fixture is copied to `/r/<name>` and made a git repo, as `materializeFixture` does, then `codeplumb init` runs there. The first row is the exception: the bare image.

| Case                                                                      | linux/arm64                                                                                                                                                               | linux/amd64         |
| ------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------- |
| Bare `node:26-alpine` (no python, make or compiler), `codeplumb init`     | exit 1: `installing dependencies failed (npm ci exited with code 1)`; `deps.log`: `node-gyp rebuild` of `better-sqlite3`, `Could not find any Python installation to use` | same                |
| `fixtures/pnpm-turbo` (TypeScript)                                        | exit 0, 24 files, 26 symbols, 142 edges                                                                                                                                   | exit 0, same counts |
| `fixtures/go-basic`                                                       | exit 0, 12 files, 36 symbols, 69 edges                                                                                                                                    | exit 0, same counts |
| `fixtures/java-basic`                                                     | exit 0, 11 files, 30 symbols, 55 edges                                                                                                                                    | exit 0, same counts |
| `fixtures/python-basic`                                                   | exit 0, 9 files, 24 symbols, 53 edges                                                                                                                                     | exit 0, same counts |
| `fixtures/csharp-basic`                                                   | exit 0, 10 files, 20 symbols, 40 edges                                                                                                                                    | exit 0, same counts |
| `fixtures/rust-basic`                                                     | exit 0, 9 files, 14 symbols, 38 edges                                                                                                                                     | exit 0, same counts |
| `fixtures/clojure-basic`                                                  | exit 0, 10 files, 25 symbols, 57 edges                                                                                                                                    | exit 0, same counts |
| Languages skipped (`no tree-sitter <Lang> prebuild for <platform>` lines) | none                                                                                                                                                                      | none                |
| `codeplumb search slugify` in `pnpm-turbo`                                | exit 0, two `slugify` rows (`apps/web/src/lib/slug.ts:1`, `packages/utils/src/slug.ts:2`)                                                                                 | same                |
| `codeplumb search main` in `go-basic`                                     | exit 0, `tools/main.go:5`, `cmd/server/main.go:10`                                                                                                                        | same                |

Notes on the install step:

- `better-sqlite3` 13.1.1 ships prebuilds for musl but no `install` script. It has a `binding.gyp`, so npm runs its implicit `node-gyp rebuild` during `npm ci --ignore-scripts=false` (the CLI's first-run install). On the bare image that needs python3, make and a C++ compiler, so first run fails. This is not specific to musl: the same failure was seen once on `node:26-slim` (glibc, arm64, `sha256:0266f6c9d930c7e62881a56f737231ea23fc02b0e96703da0784a09032f71389`) without a compiler. The compile at install was never asked for here and is not part of the claim: at run time `better-sqlite3` picks its shipped musl prebuild first (`lib/binding.js`, `getPrebuildPath`), and step 1 above loaded it with no compile at all.
- Indexing one fixture took 54 to 547 ms (not a benchmark: emulated amd64 and a laptop).

### Precise mode on Alpine (step 5)

- `@sourcegraph/scip-typescript` installs on Alpine with npm on both architectures, and `scip-typescript index --infer-tsconfig` writes an index for `pnpm-turbo` (exit 0). `codeplumb index --scip` reads it: `scip: 22 documents, 4 edges, 195 unmapped, 21 other references, 0 stale`. (`--pnpm-workspaces` needs `pnpm` in the image, which `node:26-alpine` does not have.)
- `@sourcegraph/scip-python` installs (npm package only; not run, it needs a Python runtime).
- No SCIP indexer is needed or run by CodePlumb. With `--scip` naming a missing file, the fallback line appears once and the run exits 0: `codeplumb: SCIP index /r/missing.scip not found; keeping inferred edges`.
- The other indexers (scip-go, scip-java, rust-analyzer, scip-dotnet) were not tried.

## Windows arm64: verified by registry metadata only

No test was run on Windows arm64. The data below is from `npm view` and the published tarballs at the pinned versions (checked 2026-12-08), and from the lockfile `plugin/deps/core/package-lock.json`.

| Package (pinned)                                                                                          | win32-arm64     | Evidence                                                                                                                                                                                                             |
| --------------------------------------------------------------------------------------------------------- | --------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@ast-grep/napi` 0.51.3                                                                                   | prebuild exists | optional dependency `@ast-grep/napi-win32-arm64-msvc@0.51.3` (`os: win32`, `cpu: arm64`); in the lockfile                                                                                                            |
| `oxc-parser` 0.158.0                                                                                      | prebuild exists | `@oxc-parser/binding-win32-arm64-msvc@0.158.0`; in the lockfile                                                                                                                                                      |
| `oxc-resolver` 11.24.2                                                                                    | prebuild exists | `@oxc-resolver/binding-win32-arm64-msvc@11.24.2`; in the lockfile                                                                                                                                                    |
| `better-sqlite3` 13.1.1                                                                                   | prebuild exists | `prebuilds/win32-arm64.node` in the tarball (1,966,592 bytes)                                                                                                                                                        |
| `sqlite-vec` 0.1.9                                                                                        | none            | optional dependencies are `linux-x64`, `linux-arm64`, `darwin-x64`, `darwin-arm64`, `windows-x64`; `sqlite-vec-windows-arm64` is a 404                                                                               |
| `@ast-grep/lang-go` 0.0.6, `lang-java` 0.0.7, `lang-python` 0.0.6, `lang-csharp` 0.0.6, `lang-rust` 0.0.7 | none            | each tarball ships `parser.so` for Linux ARM64, Linux X64, macOS ARM64, macOS X64 and Windows X64 only; the `postinstall` logs `no prebuild for Windows ARM64` and tries `tree-sitter build`, which is not installed |

What a user sees on Windows arm64, from SPEC section 2 and the table:

- TypeScript, TSX and Clojure are indexed: they need `better-sqlite3`, `@ast-grep/napi`, `oxc-parser` and `oxc-resolver`, which all have arm64 prebuilds, and the Clojure reader loads on every platform (SPEC section 2).
- `.go`, `.java`, `.py`, `.pyi`, `.cs` and `.rs` files are not indexed. `codeplumb` prints one stderr line per language, for example `go: no tree-sitter Go prebuild for <platform>; Go files skipped`, and the other languages go on.
- Vector tiers (semantic search, vector duplicate tiers) are unavailable because `sqlite-vec` does not load; SPEC section 2 already says they degrade when it cannot load.
- The `codeplumb` npm package (`npx codeplumb`) declares `os: ["darwin", "linux"]`, so npm refuses it on every Windows machine. The plugin bundle is the path on Windows.

The earlier SPEC wording "there is none [no `@ast-grep/napi` prebuild] for Windows arm64" was wrong at 0.51.3: the napi binary exists. Only the language grammars do not. SPEC section 2 is corrected in the same change.
