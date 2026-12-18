// pnpm eval:precise [--only <name>...] [--repos <file>] [--runs <n>] [--report <file>] [--json <file>] [--both-setups]
// `--role tuning|held-out|all` (default held-out) picks the repos by role; verdicts use held-out repos only; `--audit` on a
// held-out repo needs `--audit-held-out` (final checkpoints only).
// `--drop-dangling-symlinks` deletes the dangling symlinks of the copy before `init` (scip-typescript 0.6.2 crashes on one
// with `--infer-tsconfig`); such a repo is reported under the name `<name> (dangling symlinks removed)`.
// `--audit <n> [--seed <int>]` also writes `<report>.audit.md` (needs `--report`): per repo, n truth edges and n graph edges
// (plus n false positives and n false negatives, each with its error bucket)
// drawn with a seeded generator, to be checked by hand; `--audit-result <file>` reads the checked file back and adds the
// error counts and 95% Wilson intervals to the report (with `--combine`, or alone).
// pnpm eval:precise --combine <results.json>... [--report <file>]   (one report from the `--json` files of several runs)
// The proof of precise mode (spec section 13): for each repo of evals/precise/repos.json, cloned at its SHA
// (`pnpm eval:clone --repos evals/precise/repos.json`), `codeplumb init` runs in a fresh CLAUDE_PLUGIN_DATA with the
// default precise mode (CodePlumb starts the SCIP indexer itself), then `codeplumb index --dump --scip <the files init
// wrote>` dumps the graph that is scored. Every repo is run `--runs` times (default 3), each time on a fresh copy of the
// clone, so no indexer (scip-java, scip-dotnet and rust-analyzer build) ever writes into the shared clone.
//
// Per run, from `<dataDir>/scip/<repo>/<lang>.scip` and the dump: edge recall, edge precision, symbol recall and file
// coverage (`scoreEdges`, spec section 13), the documents of the index that are files of the repo and how many of them
// are stale, plus the indexer's wall time (the `precise:` line of init), the wall time of init and its peak resident
// memory (`/usr/bin/time`, which includes the indexer). The bar is per language, on the worst run of every repo: edge
// recall and edge precision at least 97%, file coverage at least 95%, and no stale document. A missed bar is a result,
// not an error.
//
// Where things are, all outside this repository:
//   CODEPLUMB_OSS_DIR              the clones (as for eval:clone)
//   CODEPLUMB_PRECISE_WORK_DIR     the copies and the Python environments (default `<tmpdir>/codeplumb-precise-work`)
//   CODEPLUMB_CLI                  the built CLI (default plugin/dist/cli.js)
//   CODEPLUMB_SCIP_<LANG>          the indexer binaries, as for CodePlumb itself; the rest is found on PATH
//   CODEPLUMB_PACKS_PYTHON         the Python that makes the environment of a Python repo (default `python3`)
// A repo with `setup` (argv lists, no shell, 30 minutes each, e.g. `pnpm install --frozen-lockfile --ignore-scripts`) has them
// run in the copy before `init`; the report lists them. `--both-setups` measures each repo that has `setup` twice, with
// and without it (reported as `<name> (with setup)` and `<name> (without setup)`).
// A Python repo is indexed with its `pip` packages and `pythonPath` folders on the indexer's environment (the same
// setup as the packs proof); CodePlumb does not make that environment. Exit 0: the proof ran. 1: a step failed.
// 2: invalid input.
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import os, { tmpdir } from "node:os";
import { isAbsolute, join, posix, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  INDEXER_LANGS,
  INDEXERS,
  type IndexerLang,
  readScip,
  type ScipDocument,
  type ScipOccurrence,
  scipDescriptor,
} from "../packages/core/src/scip/index.js";
import { InputError, type Repo, readRepos, repoRoot, targetDir } from "./eval-lib.js";
import { atLeast, type Dump, type Frac, frac, pct, show } from "./eval-packs-score.js";
import { analyzedFiles, kondoTruth, scoreClojure } from "./eval-precise-clojure.js";
import {
  type AuditSample,
  addBucketCounts,
  type BucketCounts,
  buildAuditSample,
  type EdgeScore,
  emptyBucketCounts,
  formatAudit,
  formatAuditResult,
  formatBucketTables,
  mergedDocuments,
  parseAuditResult,
  scoreEdges,
} from "./eval-precise-score.js";

export const preciseReposPath = join(repoRoot, "evals/precise/repos.json");

/** The bar of a language (confirmed by the maintainer on 2026-12-10). */
export const BAR_STALE = 0;
export const BAR_RECALL_PERCENT = 97;
export const BAR_PRECISION_PERCENT = 97;
export const BAR_FILE_COVERAGE_PERCENT = 95;

const SYMBOL_ROLE_DEFINITION = 0x1;

/** The language id of the index (`files.lang` of the dump) of an indexer language. */
const dumpLangOf = (l: IndexerLang): string => (l === "ts" ? "typescript" : l);

/** The languages eval:precise scores: the SCIP indexers' and Clojure (clj-kondo; `eval-precise-clojure.ts`). */
export const EVAL_LANGS = [...INDEXER_LANGS, "clojure"] as const;
export type EvalLang = IndexerLang | "clojure";

const SOURCE_EXTENSIONS: Record<IndexerLang, readonly string[]> = {
  ts: [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"],
  go: [".go"],
  java: [".java"],
  python: [".py", ".pyi"],
  csharp: [".cs"],
  rust: [".rs"],
};

/**
 * Whether an indexer of the language can own the file, for the file-coverage denominator (spec section 13): a source
 * file, not a build manifest the language pack also assigns to the language (`.csproj`, `pom.xml`, `Cargo.toml`,
 * `pyproject.toml`), and for Go not in a folder the go tool never builds (a name starting with `_` or `.`, or
 * `testdata`).
 */
export function indexableByIndexer(path: string, lang: IndexerLang): boolean {
  if (!SOURCE_EXTENSIONS[lang].some((e) => path.endsWith(e))) return false;
  if (lang === "go") {
    const dirs = path.split("/").slice(0, -1);
    if (dirs.some((d) => d.startsWith("_") || d.startsWith(".") || d === "testdata")) return false;
  }
  return true;
}

/** The tables of a `Cargo.toml` that name a target, and the auto-discovered target files of a package (Cargo's layout). */
const TARGET_TABLES = new Set(["lib", "bin", "example", "test", "bench"]);
const AUTO_TARGETS = [
  /^src\/(?:lib|main)\.rs$/,
  /^src\/bin\/[^/]+\.rs$/,
  /^(?:src\/bin|examples|tests|benches)\/[^/]+\/main\.rs$/,
  /^(?:examples|tests|benches)\/[^/]+\.rs$/,
  /^build\.rs$/,
];

/** The `path` of every target table and the `build` script of a `Cargo.toml` (`[package]` absent: null). */
function cargoTargets(text: string): string[] | null {
  let table = "";
  let isPackage = false;
  const out: string[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/#.*$/, "").trim();
    const head = /^\[\[?\s*([A-Za-z0-9_.-]+)\s*\]\]?$/.exec(line);
    if (head) {
      table = head[1] as string;
      if (table === "package") isPackage = true;
      continue;
    }
    const value = /^(path|build)\s*=\s*"([^"]+)"/.exec(line);
    if (!value) continue;
    if ((value[1] === "path" && TARGET_TABLES.has(table)) || (value[1] === "build" && table === "package")) {
      out.push(value[2] as string);
    }
  }
  return isPackage ? out : null;
}

/**
 * The module declarations of a Rust file: each `mod name;` with the inline modules around it and its `#[path]`, and
 * each `include!("file")`. Comments, strings and character literals are skipped, so a brace in them does not count.
 */
function moduleDeclarations(
  text: string,
): { name?: string; inline: string[]; path?: string; include?: string }[] {
  const out: { name?: string; inline: string[]; path?: string; include?: string }[] = [];
  const token =
    /\/\/[^\n]*|\/\*[\s\S]*?\*\/|#\[\s*path\s*=\s*"([^"]+)"\s*\]|include!\s*\(\s*"([^"]+)"\s*\)|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)'|\bmod\s+(?:r#)?([A-Za-z_][A-Za-z0-9_]*)\s*([;{])|[{}]/g;
  const inline: { name: string; depth: number }[] = [];
  let depth = 0;
  let path: string | undefined;
  for (const m of text.matchAll(token)) {
    const t = m[0];
    if (m[1] !== undefined) path = m[1];
    else if (m[2] !== undefined) out.push({ inline: inline.map((i) => i.name), include: m[2] });
    else if (m[3] !== undefined) {
      if (m[4] === ";")
        out.push({ name: m[3], inline: inline.map((i) => i.name), ...(path ? { path } : {}) });
      else inline.push({ name: m[3], depth: ++depth });
      path = undefined;
    } else if (t === "{") depth++;
    else if (t === "}") {
      depth--;
      while (inline.length > 0 && (inline[inline.length - 1] as { depth: number }).depth > depth)
        inline.pop();
    }
  }
  return out;
}

/**
 * The Rust files some Cargo target compiles (a target root of a package, by its `Cargo.toml` tables or Cargo's
 * auto-discovered layout, and every file its `mod` declarations, `#[path]` attributes and `include!` reach, whatever
 * their `cfg`), among `paths` (repo-relative). A file of no package is not judged and is returned too. Module paths
 * are resolved liberally (both `name.rs` and `name/mod.rs`, both folders for a `#[path]` file), so a file is left out
 * only when no declaration can reach it, such as a trybuild case under `tests/ui/`.
 */
export function cargoCompiled(
  paths: readonly string[],
  read: (path: string) => string | undefined,
): Set<string> {
  const rs = paths.filter((p) => p.endsWith(".rs"));
  const exists = new Set(rs);
  const packages = new Map<string, string[]>(); // package folder ("" for the root) -> target roots
  const packageOf = new Map<string, string | null>();
  const owner = (file: string): string | null => {
    for (let dir = posix.dirname(file); ; dir = posix.dirname(dir)) {
      const key = dir === "." ? "" : dir;
      let known = packageOf.get(key);
      if (known === undefined) {
        const text = read(key === "" ? "Cargo.toml" : `${key}/Cargo.toml`);
        const targets = text === undefined ? null : cargoTargets(text);
        known = targets === null ? null : key;
        packageOf.set(key, known);
        if (targets !== null)
          packages.set(
            key,
            targets.map((t) => posix.normalize(key === "" ? t : `${key}/${t}`)),
          );
      }
      if (known !== null) return known;
      if (key === "") return null;
    }
  };
  const out = new Set<string>();
  const roots: string[] = [];
  for (const f of rs) {
    const pkg = owner(f);
    if (pkg === null) {
      out.add(f);
      continue;
    }
    const rel = pkg === "" ? f : f.slice(pkg.length + 1);
    if (AUTO_TARGETS.some((re) => re.test(rel))) roots.push(f);
  }
  for (const targets of packages.values()) roots.push(...targets.filter((t) => exists.has(t)));
  const queue = roots.map((f) => ({ file: f, dirs: [posix.dirname(f)] }));
  while (queue.length > 0) {
    const { file, dirs } = queue.pop() as { file: string; dirs: string[] };
    if (out.has(file)) continue;
    out.add(file);
    const text = read(file);
    if (text === undefined) continue;
    const here = posix.dirname(file);
    for (const d of moduleDeclarations(text)) {
      const visit = (target: string, childDirs: string[]): void => {
        const t = posix.normalize(target);
        if (exists.has(t) && !out.has(t)) queue.push({ file: t, dirs: childDirs });
      };
      const bases = dirs.map((b) => [b, ...d.inline].join("/"));
      if (d.include !== undefined) {
        visit(`${here}/${d.include}`, dirs);
      } else if (d.path !== undefined) {
        for (const b of d.inline.length > 0 ? bases : [here]) {
          const t = `${b}/${d.path}`;
          visit(t, [posix.dirname(t), t.replace(/\.rs$/, "")]);
        }
      } else if (d.name !== undefined) {
        for (const b of bases) {
          visit(`${b}/${d.name}.rs`, [`${b}/${d.name}`]);
          visit(`${b}/${d.name}/mod.rs`, [`${b}/${d.name}`]);
        }
      }
    }
  }
  return out;
}

/** The documents of a run and the files they cover. */
export interface FileCounts {
  /** Documents of the index that are files of the repo. */
  documents: number;
  /** Files of the language the graph holds that the index has no document for. */
  filesWithoutDocument: number;
  filesOfLang: number;
}

/** How to read the files of the repo, to tell stale documents; without it no document counts as stale. */
export interface StaleSources {
  read(path: string): { text: string; mtimeMs: number } | undefined;
  indexMtimeMs: number;
}

const sliceLine = (line: string, start: number, end: number, encoding: number): string | undefined => {
  if (start < 0 || end < start) return undefined;
  if (encoding === 1) {
    const bytes = Buffer.from(line, "utf8");
    return end > bytes.length ? undefined : bytes.subarray(start, end).toString("utf8");
  }
  if (encoding === 3) {
    const points = Array.from(line);
    return end > points.length ? undefined : points.slice(start, end).join("");
  }
  return end > line.length ? undefined : line.slice(start, end);
};

const unquote = (s: string): string =>
  s.length >= 2 && /^['"`]/.test(s) && s.endsWith(s[0] as string) ? s.slice(1, -1) : s;

/** The `isStale` test of `packages/core/src/scip/map.ts`, replicated (not imported) so that the script stays a measurement. */
function isStaleDocument(
  doc: ScipDocument,
  src: { text: string; mtimeMs: number },
  indexMtimeMs: number,
): boolean {
  if (doc.text !== undefined)
    return (
      createHash("sha256").update(Buffer.from(doc.text, "utf8")).digest("hex") !==
      createHash("sha256").update(Buffer.from(src.text, "utf8")).digest("hex")
    );
  if (src.mtimeMs > indexMtimeMs) return true;
  const lines = src.text.split(/\r?\n/);
  for (const o of doc.occurrences as ScipOccurrence[]) {
    if (o.symbol.startsWith("local ")) continue;
    if (o.line < 0 || o.line >= lines.length || o.endLine >= lines.length) return true;
    if (o.endLine !== o.line || o.startCharacter === o.endCharacter) continue;
    const text = sliceLine(lines[o.line] as string, o.startCharacter, o.endCharacter, doc.positionEncoding);
    if (text === undefined) return true;
    if ((o.roles & SYMBOL_ROLE_DEFINITION) === 0) continue;
    const d = scipDescriptor(o.symbol);
    if (!d || (d.suffix !== "type" && d.suffix !== "term" && d.suffix !== "method")) continue;
    if (d.name.startsWith("<") || d.name === "default") continue;
    if (unquote(text) !== d.name) return true;
  }
  return false;
}

/**
 * The documents of one index and the files of the language they cover. A file of the language counts when an indexer
 * can own it (`indexableByIndexer`; for Rust, `cargoCompiled` or a file with a document).
 */
export async function scoreFiles(
  dump: Dump,
  documents: AsyncIterable<ScipDocument>,
  lang: IndexerLang,
  sources?: StaleSources,
): Promise<FileCounts> {
  const fileByPath = new Map(dump.files.map((f) => [f.path, f]));
  const withDocument = new Set<string>();
  let docs = 0;
  for await (const doc of documents) {
    const file = fileByPath.get(doc.path);
    if (!file) continue;
    docs++;
    withDocument.add(file.id);
  }
  // Rust: a file no Cargo target compiles (a trybuild case) has no document from any indexer, like a Go `testdata` file.
  const compiled =
    lang === "rust" && sources
      ? cargoCompiled(
          dump.files.map((f) => f.path),
          (p) => sources.read(p)?.text,
        )
      : undefined;
  const ofLang = dump.files.filter(
    (f) =>
      f.lang === dumpLangOf(lang) &&
      indexableByIndexer(f.path, lang) &&
      (compiled === undefined || compiled.has(f.path) || withDocument.has(f.id)),
  );
  return {
    documents: docs,
    filesWithoutDocument: ofLang.filter((f) => !withDocument.has(f.id)).length,
    filesOfLang: ofLang.length,
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Running.

interface PreciseLine {
  lang: string;
  status: string;
  ms: number;
  shards?: { ok: number; total: number };
}
interface ScipLine {
  documents: number;
  edges: number;
  unmapped: number;
  otherRefs: number;
  stale: number;
  /** Absent in output of a build from before owner attribution. */
  memberRefs?: number;
  external?: number;
  unmodeled?: number;
}
export interface RunResult {
  run: number;
  initWallMs: number;
  initRssBytes: number;
  loadAvg: number[];
  precise: PreciseLine[];
  scip: ScipLine | null;
  /** The indexer of the repo's language: how it ended (`ok`, `failed`, `missing`, or `not started`). */
  indexerStatus: string;
  indexerMs: number | null;
  warnings: string[];
  /** Dangling symlinks deleted from the copy before `init` (`--drop-dangling-symlinks`). */
  droppedSymlinks?: number;
  /** How many index files were read (the shards of the language). */
  indexFiles?: number;
  /** The documents and files of the run; null when there was no index to score. */
  coverage: FileCounts | null;
  /** The edge scores of the run; absent in result files made before the edge scorer was wired in. */
  edges?: EdgeScores | null;
  /** A TypeScript repo with JavaScript files: the scores of its JavaScript files alone (`jsView`). */
  edgesJs?: EdgeScores;
  /** The audit sample of the repo, drawn on the first run when `--audit` is given. */
  audit?: AuditSample;
  /** Why the edges of the first run are wrong: false positives and false negatives per bucket. */
  errorBuckets?: BucketCounts;
}
/** The four scores of the new bar, each a fraction. */
export interface EdgeScores {
  edgeRecall: Frac;
  edgePrecision: Frac;
  symbolRecall: Frac;
  /** Files of the language with a document that is not stale, over the files of the language in the graph. */
  fileCoverage: Frac;
}
export interface RepoResult {
  name: string;
  lang: EvalLang;
  sha: string;
  runs: RunResult[];
  /** The setup commands that ran in the copy before `init`; absent when none did. */
  setup?: string[][];
  /** The repo's role; absent (old result files) means held-out. */
  role?: RepoRole;
}

export type RepoRole = "tuning" | "held-out";
export type RoleFlag = RepoRole | "all";

/** The role line of a combined report: the one role of every result, or `all` when they differ (#214). Pure. */
export const combinedRole = (results: readonly { role?: RepoRole }[]): RoleFlag => {
  const roles = new Set(results.map((r) => r.role ?? "held-out"));
  return roles.size === 1 ? ([...roles][0] as RoleFlag) : "all";
};

/** The repos of `role` (all of them for `all`). */
export const reposOfRole = <T extends { role: RepoRole }>(repos: T[], role: RoleFlag): T[] =>
  role === "all" ? repos : repos.filter((r) => r.role === role);

/** Error buckets (and audit sites) are collected for tuning repos only; held-out repos need `--audit-held-out`. */
export const collectsErrors = (role: RepoRole, auditHeldOut: boolean): boolean =>
  role === "tuning" || auditHeldOut;

/** Refuses `--audit` on a held-out repo unless `--audit-held-out` is given. */
export function checkAuditRoles(
  repos: { name: string; role: RepoRole }[],
  audit: number,
  allow: boolean,
): void {
  if (audit <= 0 || allow) return;
  const held = repos.filter((r) => r.role === "held-out").map((r) => r.name);
  if (held.length > 0)
    throw new InputError(
      `--audit on held-out repos (${held.join(", ")}) is refused: audits and fixes use --role tuning repos; pass --audit-held-out only for a final checkpoint`,
    );
}

const mb = (b: number) => `${Math.ceil(b / 1048576)} MB`;
const sec = (ms: number) => `${(ms / 1000).toFixed(1)} s`;

export function parsePrecise(text: string): PreciseLine[] {
  return [...text.matchAll(/^\s*precise:\s+(\S+)\s+(\S+)\s+\((\d+) ms(?:, (\d+) of (\d+) shards)?\)/gm)].map(
    (m) => ({
      lang: m[1] as string,
      status: m[2] as string,
      ms: Number(m[3]),
      ...(m[4] !== undefined ? { shards: { ok: Number(m[4]), total: Number(m[5]) } } : {}),
    }),
  );
}

export function parseScipLine(text: string): ScipLine | null {
  const m = /scip:\s+(\d+) documents, (\d+) edges, (\d+) unmapped, (\d+) other references, (\d+) stale/.exec(
    text,
  );
  const t = /scip:[^\n]*?(\d+) member references, (\d+) external, (\d+) unmodeled/.exec(text);
  const tail = t ? { memberRefs: Number(t[1]), external: Number(t[2]), unmodeled: Number(t[3]) } : {};
  return m
    ? {
        documents: Number(m[1]),
        edges: Number(m[2]),
        unmapped: Number(m[3]),
        otherRefs: Number(m[4]),
        stale: Number(m[5]),
        ...tail,
      }
    : null;
}

function parseArgs(argv: string[]) {
  const out = {
    only: [] as string[],
    repos: undefined as string | undefined,
    runs: 3,
    report: undefined as string | undefined,
    json: undefined as string | undefined,
    combine: [] as string[],
    dropDanglingSymlinks: false,
    bothSetups: false,
    audit: 0,
    auditHeldOut: false,
    role: "held-out" as RoleFlag,
    seed: 1,
    auditResult: undefined as string | undefined,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--repos") out.repos = argv[++i];
    else if (a === "--report") out.report = argv[++i];
    else if (a === "--json") out.json = argv[++i];
    else if (a === "--audit-result") out.auditResult = argv[++i];
    else if (a === "--audit") {
      out.audit = Number(argv[++i]);
      if (!Number.isInteger(out.audit) || out.audit < 1)
        throw new InputError("--audit needs a positive integer");
    } else if (a === "--seed") {
      out.seed = Number(argv[++i]);
      if (!Number.isInteger(out.seed)) throw new InputError("--seed needs an integer");
    } else if (a === "--drop-dangling-symlinks") out.dropDanglingSymlinks = true;
    else if (a === "--both-setups") out.bothSetups = true;
    else if (a === "--audit-held-out") out.auditHeldOut = true;
    else if (a === "--role") {
      const v = argv[++i];
      if (v !== "tuning" && v !== "held-out" && v !== "all")
        throw new InputError("--role needs tuning, held-out or all");
      out.role = v;
    } else if (a === "--combine") {
      while (argv[i + 1] && !argv[i + 1]?.startsWith("--")) out.combine.push(argv[++i] as string);
    } else if (a === "--runs") {
      out.runs = Number(argv[++i]);
      if (!Number.isInteger(out.runs) || out.runs < 1)
        throw new InputError("--runs needs a positive integer");
    } else if (a === "--only") {
      while (argv[i + 1] && !argv[i + 1]?.startsWith("--")) out.only.push(argv[++i] as string);
    } else throw new InputError(`unknown argument ${a}`);
  }
  return out;
}

/** `<report>.audit.md`: a report named `x.md` gets `x.audit.md`. */
export const auditPath = (report: string): string => resolve(report).replace(/(\.md)?$/, ".audit.md");

const workDir = () =>
  resolve(process.env.CODEPLUMB_PRECISE_WORK_DIR || join(tmpdir(), "codeplumb-precise-work"));
const cliPath = () => resolve(process.env.CODEPLUMB_CLI || join(repoRoot, "plugin/dist/cli.js"));

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

function langOf(r: Repo): EvalLang {
  const l = r.lang[0] as string;
  if (r.lang.length !== 1 || !(EVAL_LANGS as readonly string[]).includes(l))
    throw new InputError(`${r.name}: lang must be one of ${EVAL_LANGS.join(", ")}`);
  return l as EvalLang;
}

function checkClone(r: Repo): string {
  const dir = targetDir(r);
  const rel = relative(repoRoot, dir);
  if (rel === "" || (!rel.startsWith("..") && !isAbsolute(rel)))
    throw new InputError(`${dir} is inside this repository`);
  if (!existsSync(dir))
    throw new InputError(
      `${r.name}: no clone at ${dir}; run pnpm eval:clone --repos evals/precise/repos.json`,
    );
  if (git(dir, "rev-parse", "HEAD") !== r.sha)
    throw new InputError(`${r.name}: the clone is not at ${r.sha}`);
  if (git(dir, "status", "--porcelain") !== "") throw new InputError(`${r.name}: the clone has a dirty tree`);
  return dir;
}

/** The environment a Python repo is indexed in: a virtual environment with its pip packages and its source roots. */
function pythonEnv(r: Repo, copy: string): NodeJS.ProcessEnv {
  const venv = join(workDir(), `venv-${r.name}`);
  if (!existsSync(venv)) {
    const py = process.env.CODEPLUMB_PACKS_PYTHON || "python3";
    execFileSync(py, ["-m", "venv", venv], { stdio: "ignore" });
    if (r.pip && r.pip.length > 0)
      execFileSync(join(venv, "bin/pip"), ["install", "-q", ...r.pip], { stdio: "ignore" });
  }
  return {
    PATH: `${join(venv, "bin")}:${process.env.PATH ?? ""}`,
    ...(r.pythonPath && r.pythonPath.length > 0
      ? { PYTHONPATH: r.pythonPath.map((p) => join(copy, p)).join(":") }
      : {}),
  };
}

/** Time allowed to each setup command. */
export const SETUP_TIMEOUT_MS = 30 * 60_000;

export type SetupRunner = (
  cmd: string,
  args: string[],
  opts: { cwd: string; timeout: number; shell: false },
) => { status: number | null; error?: Error; signal?: NodeJS.Signals | null };

const spawnSetup: SetupRunner = (cmd, args, opts) =>
  spawnSync(cmd, args, { ...opts, stdio: "ignore", env: process.env });

/** Runs the repo's `setup` commands in `cwd`, in order, each as an argv list without a shell; the first failure throws. */
export function runSetup(r: Pick<Repo, "name" | "setup">, cwd: string, run: SetupRunner = spawnSetup): void {
  for (const argv of r.setup ?? []) {
    const [cmd, ...args] = argv as [string, ...string[]];
    const res = run(cmd, args, { cwd, timeout: SETUP_TIMEOUT_MS, shell: false });
    if (res.error || res.status !== 0)
      throw new Error(
        `${r.name}: setup \`${argv.join(" ")}\` failed (${res.error?.message ?? (res.signal ? `signal ${res.signal}` : `exit ${res.status}`)})`,
      );
  }
}

/** The names of one repo's entries: with `--both-setups` a repo that has `setup` is measured twice. */
export function setupVariants(r: Pick<Repo, "setup">, both: boolean): { suffix: string; setup: boolean }[] {
  if (!r.setup || r.setup.length === 0) return [{ suffix: "", setup: false }];
  return both
    ? [
        { suffix: " (without setup)", setup: false },
        { suffix: " (with setup)", setup: true },
      ]
    : [{ suffix: "", setup: true }];
}

/** `<dir>/scip/<repo>/<lang>.scip` under a plugin data directory, wherever the repo's folder is. */
export function findScipFiles(data: string): string[] {
  const out: string[] = [];
  const walk = (dir: string, depth: number) => {
    let entries: import("node:fs").Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const p = join(dir, e.name);
      if (e.isFile() && e.name.endsWith(".scip") && dir.split("/").includes("scip")) out.push(p);
      else if (e.isDirectory() && depth < 8) walk(p, depth + 1);
    }
  };
  walk(data, 0);
  return out.sort();
}

/** The index files of one language: `<lang>.scip` and the shards `<lang>.<id>.scip` (`<id>` is `[a-z0-9-]+`), by name. */
export function scipFilesOf(files: string[], lang: string): string[] {
  const own = new RegExp(`^${lang}(\\.[a-z0-9-]+)?\\.scip$`);
  return files.filter((f) => own.test(f.slice(f.lastIndexOf("/") + 1))).sort();
}

/**
 * The folder of an index's `project_root` relative to the repo copy `root`, with `/` ("" for the root itself), or
 * undefined when it is no folder of the copy. A shard of a nested Go module or Rust workspace writes paths relative to
 * its own folder.
 */
export function rootPrefix(projectRoot: string, root: string): string | undefined {
  if (!projectRoot.startsWith("file:")) return undefined;
  const real = (d: string): string => {
    try {
      return realpathSync(d);
    } catch {
      return d;
    }
  };
  let dir: string;
  try {
    dir = fileURLToPath(projectRoot);
  } catch {
    return undefined;
  }
  const rel = relative(real(root), real(dir));
  return rel.startsWith("..") || isAbsolute(rel) ? undefined : rel.split(sep).join("/");
}

async function* documentsOfFile(file: string, root?: string): AsyncGenerator<ScipDocument> {
  let prefix: string | undefined;
  for await (const it of readScip(file)) {
    if (it.kind === "metadata")
      prefix = root === undefined ? undefined : rootPrefix(it.metadata.projectRoot, root);
    else if (it.kind === "document")
      yield prefix ? { ...it.document, path: posix.join(prefix, it.document.path) } : it.document;
  }
}

/**
 * The documents of several index files as one index (the first document of a path wins), with paths made relative to
 * the repo copy `root` when given.
 */
const documentsOf = (files: string[], root?: string): AsyncGenerator<ScipDocument> =>
  mergedDocuments(files.map((f) => documentsOfFile(f, root)));

/** Deletes the symlinks of `dir` whose target does not exist (not inside `.git`), and returns how many. */
function dropDanglingSymlinks(dir: string): number {
  let n = 0;
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      if (e.name === ".git" || e.name === "node_modules") continue;
      const p = join(d, e.name);
      if (e.isSymbolicLink()) {
        if (!existsSync(p)) {
          rmSync(p, { force: true });
          n++;
        }
      } else if (e.isDirectory()) walk(p);
    }
  };
  walk(dir);
  return n;
}

/** The four scores of a run: the scorer's, and the files of the language that have a document that is not stale. */
/** A JavaScript file of a TypeScript repo (scip-typescript indexes both). */
export const JS_PATH = /\.(?:js|jsx|mjs|cjs)$/;

/**
 * The inputs that score the JavaScript files of a TypeScript repo alone: for the edges, the graph edges of JavaScript
 * files and, of the documents, the references of JavaScript documents (the definitions of every document stay, so a
 * reference to a TypeScript symbol still has its target); for the file coverage, the JavaScript files of the graph.
 */
export function jsView(dump: Dump): { edges: Dump; files: Dump } {
  const js = new Set(dump.files.filter((f) => JS_PATH.test(f.path)).map((f) => f.id));
  // An edge belongs to the file of its source: a file node, or a symbol of the file.
  const fileOf = new Map(dump.symbols.map((s) => [s.id, s.fileId]));
  return {
    edges: { ...dump, edges: dump.edges.filter((e) => js.has(fileOf.get(e.src) ?? e.src)) },
    files: { ...dump, files: dump.files.filter((f) => js.has(f.id)) },
  };
}

/** The documents with the references of non-JavaScript documents dropped (definitions kept), for `jsView`. */
export async function* jsDocuments(docs: AsyncIterable<ScipDocument>): AsyncGenerator<ScipDocument> {
  for await (const d of docs) {
    yield JS_PATH.test(d.path)
      ? d
      : { ...d, occurrences: d.occurrences.filter((o) => (o.roles & SYMBOL_ROLE_DEFINITION) !== 0) };
  }
}

export function edgeScoresOf(score: EdgeScore, coverage: FileCounts, stale: number): EdgeScores {
  const withDocument = Math.max(0, coverage.filesOfLang - coverage.filesWithoutDocument - stale);
  return {
    edgeRecall: score.recall,
    edgePrecision: score.precision,
    symbolRecall: score.symbolRecall,
    fileCoverage: frac(withDocument, coverage.filesOfLang),
  };
}

/**
 * The scores of a Clojure run (spec section 13): the graph of `codeplumb index --dump` (a full run, so clj-kondo runs
 * again and rewrites its cache), against `kondoTruth` of the copy. A file's document is its analysis in the product's
 * cache (`clojure.kondo.json`): a Clojure file of the graph that the cache's analysis names has one, stale when the
 * cache's hash of it is not the file's sha256. File coverage counts the Clojure files of the graph that the truth names
 * (a file with no form has nothing to analyze). With no cache (clj-kondo missing or failed) there is nothing to score.
 */
function scoreClojureRun(
  copy: string,
  data: string,
  env: NodeJS.ProcessEnv,
  status: string,
): Pick<RunResult, "coverage" | "edges" | "scip"> {
  if (status !== "ok") return { coverage: null, edges: null, scip: null };
  const out = join(data, "dump.json");
  const fd = openSync(out, "w");
  try {
    const dump = spawnSync(process.execPath, [cliPath(), "index", "--dump"], {
      cwd: copy,
      env,
      stdio: ["ignore", fd, "pipe"],
      encoding: "utf8",
      maxBuffer: 1 << 28,
    });
    if (dump.status !== 0)
      throw new Error(`index --dump failed: ${dump.error?.message ?? dump.stderr.slice(-400)}`);
  } finally {
    closeSync(fd);
  }
  const graph = JSON.parse(readFileSync(out, "utf8")) as Dump;
  const cacheFile = findFiles(data, "clojure.kondo.json")[0];
  if (!cacheFile) return { coverage: null, edges: null, scip: null };
  const cache = JSON.parse(readFileSync(cacheFile, "utf8")) as {
    hashes?: Record<string, string>;
    analysis?: Record<string, unknown>;
  };
  const hashes = cache.hashes ?? {};
  const documented = analyzedFiles(cache.analysis);
  const read = (p: string): string | undefined => {
    try {
      return readFileSync(join(copy, p), "utf8");
    } catch {
      return undefined;
    }
  };
  const truth = kondoTruth(copy);
  const s = scoreClojure(graph, truth, read);
  const toAnalyze = new Set(truth.files);
  const files = graph.files.filter((f) => f.lang === "clojure");
  let documents = 0;
  let stale = 0;
  let fresh = 0;
  let filesOfLang = 0;
  for (const f of files) {
    const wanted = toAnalyze.has(f.path);
    if (wanted) filesOfLang++;
    if (!documented.has(f.path)) continue;
    documents++;
    let bytes: Buffer | undefined;
    try {
      bytes = readFileSync(join(copy, f.path));
    } catch {
      bytes = undefined;
    }
    if (!bytes || createHash("sha256").update(bytes).digest("hex") !== hashes[f.path]) stale++;
    else if (wanted) fresh++;
  }
  const coverage: FileCounts = { documents, filesWithoutDocument: filesOfLang - fresh, filesOfLang };
  return {
    coverage,
    scip: { documents, edges: 0, unmapped: 0, otherRefs: 0, stale },
    edges: {
      edgeRecall: s.recall,
      edgePrecision: s.precision,
      symbolRecall: s.symbolRecall,
      fileCoverage: frac(fresh, filesOfLang),
    },
  };
}

/** The files named `name` under `dir`, at most six folders deep. */
function findFiles(dir: string, name: string, depth = 0): string[] {
  if (depth > 6) return [];
  let entries: import("node:fs").Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const e of entries) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...findFiles(p, name, depth + 1));
    else if (e.name === name) out.push(p);
  }
  return out;
}

async function runOnce(
  r: Repo,
  lang: EvalLang,
  clone: string,
  run: number,
  dropLinks: boolean,
  audit?: { n: number; seed: number },
  withSetup = false,
  collectErrors = true,
): Promise<RunResult> {
  mkdirSync(workDir(), { recursive: true });
  const copy = join(workDir(), `${r.name}-run${run}`);
  rmSync(copy, { recursive: true, force: true });
  cpSync(clone, copy, { recursive: true });
  if (withSetup) runSetup(r, copy);
  const droppedSymlinks = dropLinks ? dropDanglingSymlinks(copy) : 0;
  const data = mkdtempSync(join(tmpdir(), "codeplumb-precise-data-"));
  try {
    const extra = lang === "python" ? pythonEnv(r, copy) : {};
    const env = { ...process.env, ...extra, CLAUDE_PLUGIN_DATA: join(data, "plugin-data") };
    const loadAvg = os.loadavg().map((x) => Math.round(x * 100) / 100);
    const darwin = process.platform === "darwin";
    const t0 = process.hrtime.bigint();
    const init = spawnSync("/usr/bin/time", [darwin ? "-l" : "-v", process.execPath, cliPath(), "init"], {
      cwd: copy,
      env,
      encoding: "utf8",
      maxBuffer: 1 << 28,
      timeout: 3_600_000,
    });
    const initWallMs = Number((process.hrtime.bigint() - t0) / 1_000_000n);
    if (init.status !== 0)
      throw new Error(`${r.name}: init failed: ${init.error?.message ?? init.stderr.slice(-400)}`);
    const rss = darwin
      ? /(\d+)\s+maximum resident set size/.exec(init.stderr)?.[1]
      : /Maximum resident set size \(kbytes\):\s*(\d+)/.exec(init.stderr)?.[1];
    if (!rss) throw new Error("could not read the peak memory from /usr/bin/time");
    const initRssBytes = darwin ? Number(rss) : Number(rss) * 1024;
    const precise = parsePrecise(init.stdout);
    const warnings = init.stderr
      .split("\n")
      .filter((l) => /^codeplumb: .*(failed|not found)/.test(l))
      .map((l) => l.trim());
    const mine = precise.find((p) => p.lang === lang);
    const base = {
      run,
      initWallMs,
      initRssBytes,
      loadAvg,
      precise,
      scip: parseScipLine(init.stdout),
      indexerStatus: mine?.status ?? "not started",
      indexerMs: mine?.ms ?? null,
      warnings,
      droppedSymlinks,
    };
    if (lang === "clojure") return { ...base, ...scoreClojureRun(copy, data, env, base.indexerStatus) };
    const scipFiles = scipFilesOf(findScipFiles(data), lang);
    if (scipFiles.length === 0) return { ...base, coverage: null, edges: null };
    const out = join(data, "dump.json");
    const fd = openSync(out, "w");
    try {
      const dump = spawnSync(
        process.execPath,
        [cliPath(), "index", "--dump", ...scipFiles.flatMap((f) => ["--scip", f])],
        {
          cwd: copy,
          env,
          stdio: ["ignore", fd, "pipe"],
          encoding: "utf8",
          maxBuffer: 1 << 28,
        },
      );
      if (dump.status !== 0)
        throw new Error(`${r.name}: index --dump failed: ${dump.error?.message ?? dump.stderr.slice(-400)}`);
    } finally {
      closeSync(fd);
    }
    const graph = JSON.parse(readFileSync(out, "utf8")) as Dump;
    const sources: StaleSources = {
      indexMtimeMs: Math.min(...scipFiles.map((f) => statSync(f).mtimeMs)),
      read(path) {
        const file = join(copy, path);
        try {
          return { text: readFileSync(file, "utf8"), mtimeMs: statSync(file).mtimeMs };
        } catch {
          return undefined;
        }
      },
    };
    const coverage = await scoreFiles(graph, documentsOf(scipFiles, copy), lang, sources);
    const first = run === 1 && collectErrors;
    const sample = audit !== undefined && first;
    const score = await scoreEdges(
      graph,
      documentsOf(scipFiles, copy),
      lang,
      (path) => sources.read(path)?.text,
      first,
      (doc) => {
        const src = sources.read(doc.path);
        return src !== undefined && isStaleDocument(doc, src, sources.indexMtimeMs);
      },
    );
    let edgesJs: EdgeScores | undefined;
    const view = lang === "ts" ? jsView(graph) : undefined;
    if (view && view.files.files.length > 0) {
      const jsCoverage = await scoreFiles(view.files, documentsOf(scipFiles, copy), lang, sources);
      const jsScore = await scoreEdges(
        view.edges,
        jsDocuments(documentsOf(scipFiles, copy)),
        lang,
        (path) => sources.read(path)?.text,
      );
      edgesJs = edgeScoresOf(jsScore, jsCoverage, base.scip?.stale ?? 0);
    }
    const result = {
      ...base,
      ...(score.errors ? { errorBuckets: score.errors.counts } : {}),
      indexFiles: scipFiles.length,
      coverage,
      edges: edgeScoresOf(score, coverage, base.scip?.stale ?? 0),
      ...(edgesJs ? { edgesJs } : {}),
    };
    if (sample && score.sites)
      return {
        ...result,
        audit: buildAuditSample(
          r.name,
          lang,
          score.sites,
          audit.n,
          audit.seed,
          (path) => sources.read(path)?.text,
          score.errors,
        ),
      };
    return result;
  } finally {
    rmSync(data, { recursive: true, force: true });
    rmSync(copy, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Verdicts and the report.

export interface RepoVerdict {
  name: string;
  ran: boolean;
  worstStale: number;
  /** The worst run of each score of the new bar; null when no run has it (a result file of before the scorer). */
  worstRecall: Frac | null;
  worstPrecision: Frac | null;
  worstFileCoverage: Frac | null;
  /** The new bar. */
  met: boolean;
  reason: string;
}

/** The smallest fraction of the list, null for none. */
function worstOf(list: Frac[]): Frac | null {
  let worst: Frac | null = null;
  for (const f of list) if (!worst || f.n * worst.d < worst.n * f.d) worst = f;
  return worst;
}

export function repoVerdict(r: RepoResult): RepoVerdict {
  const scored = r.runs.filter((x) => x.coverage !== null);
  if (scored.length === 0) {
    const first = r.runs[0];
    return {
      name: r.name,
      ran: false,
      worstStale: 0,
      worstRecall: null,
      worstPrecision: null,
      worstFileCoverage: null,
      met: false,
      reason: `no index: the ${r.lang} indexer ${first?.indexerStatus ?? "did not run"}`,
    };
  }
  const worstStale = Math.max(0, ...scored.map((x) => x.scip?.stale ?? 0));
  // A score that one run lacks is unmeasured for the repo.
  const withEdges = scored.every((x) => x.edges);
  const of = (pick: (e: EdgeScores) => Frac) =>
    withEdges ? worstOf(scored.map((x) => pick(x.edges as EdgeScores))) : null;
  const worstRecall = of((e) => e.edgeRecall);
  const worstPrecision = of((e) => e.edgePrecision);
  const worstFileCoverage = of((e) => e.fileCoverage);
  const met =
    worstRecall !== null &&
    worstPrecision !== null &&
    worstFileCoverage !== null &&
    atLeast(worstRecall, BAR_RECALL_PERCENT) &&
    atLeast(worstPrecision, BAR_PRECISION_PERCENT) &&
    atLeast(worstFileCoverage, BAR_FILE_COVERAGE_PERCENT) &&
    worstStale <= BAR_STALE;
  return {
    name: r.name,
    ran: true,
    worstStale,
    worstRecall,
    worstPrecision,
    worstFileCoverage,
    met,
    reason: "",
  };
}

export interface LangVerdict {
  lang: EvalLang;
  line: string;
  /** The new bar. */
  met: boolean;
  ran: boolean;
}

/** The repo of the list with the smallest value of the score, null when none has it. */
function worstRepo(list: RepoVerdict[], pick: (v: RepoVerdict) => Frac | null): [Frac, string] | null {
  let worst: [Frac, string] | null = null;
  for (const v of list) {
    const f = pick(v);
    if (f && (!worst || f.n * worst[0].d < worst[0].n * f.d)) worst = [f, v.name];
  }
  return worst;
}

/**
 * The JavaScript view of the TypeScript repos whose runs all have `edgesJs`: each run's `edges` replaced by them, so the
 * verdict of `js` reads like a language's. Stale documents are the repo's own.
 */
export function jsResults(repos: RepoResult[]): RepoResult[] {
  // A repo whose JavaScript files have no edge in the truth (one config file) has nothing to score: it is left out.
  return repos
    .filter(
      (r) => r.lang === "ts" && r.runs.length > 0 && r.runs.every((x) => (x.edgesJs?.edgeRecall.d ?? 0) > 0),
    )
    .map((r) => ({ ...r, runs: r.runs.map((x) => ({ ...x, edges: x.edgesJs ?? null })) }));
}

export function langVerdict(lang: EvalLang, repos: RepoResult[], label: string = lang): LangVerdict {
  const vs = repos.map(repoVerdict);
  const ran = vs.filter((v) => v.ran);
  if (ran.length === 0)
    return {
      lang,
      ran: false,
      met: false,
      line: `${label}: NOT RUN (${vs.map((v) => `${v.name}: ${v.reason}`).join("; ")})`,
    };
  const stale = Math.max(...ran.map((v) => v.worstStale));
  const unrun = vs.filter((v) => !v.ran);
  const met = ran.every((v) => v.met) && unrun.length === 0;
  const measured = ran.every((v) => v.worstRecall !== null);
  const score = (label: string, pick: (v: RepoVerdict) => Frac | null, bar: number): string => {
    const w = worstRepo(ran, pick);
    return `${label} ${w && measured ? `${pct(w[0])} (${w[1]})` : "n/a"}, bar ${bar}%`;
  };
  const parts = [
    score("recall", (v) => v.worstRecall, BAR_RECALL_PERCENT),
    score("precision", (v) => v.worstPrecision, BAR_PRECISION_PERCENT),
    score("file coverage", (v) => v.worstFileCoverage, BAR_FILE_COVERAGE_PERCENT),
    `stale ${stale}, bar ${BAR_STALE}`,
    ...unrun.map((v) => `${v.name} not run: ${v.reason}`),
  ];
  const verdict = met ? "MET" : measured ? "MISSED" : "NOT MEASURED";
  return { lang, ran: true, met, line: `${label}: ${verdict} (${parts.join("; ")})` };
}

export interface Environment {
  machine: string;
  node: string;
  tools: Record<string, string>;
  date: string;
}

export function formatReport(
  results: RepoResult[],
  env: Environment,
  runs: number,
  auditResult = "",
  role: RoleFlag = "held-out",
): string {
  const out: string[] = [];
  out.push("# Precise proof", "");
  out.push(
    "How completely the SCIP index that CodePlumb itself generates (precise mode, on by default) maps onto its graph, per language, on pinned public repos. Generated by `pnpm eval:precise`; the notes at the end are written by hand.",
    "",
  );
  out.push("## Setup", "");
  out.push(`- Role: ${role}${role === "tuning" ? " (not scored; verdicts use held-out repos only)" : ""}`);
  out.push(`- Date: ${env.date}`);
  out.push(`- Machine: ${env.machine}`);
  const loads = results.flatMap((r) => r.runs.map((x) => x.loadAvg[0] ?? 0));
  out.push(
    `- Node: ${env.node}. The machine was shared with other jobs: the 1-minute load average at the start of a run was between ${Math.min(...loads)} and ${Math.max(...loads)} (each run lists its own).`,
  );
  out.push("- Indexers:");
  for (const [k, v] of Object.entries(env.tools)) out.push(`  - ${k}: ${v}`);
  out.push(
    `- Commands, per repo and run (${runs} runs, each on a fresh copy of the clone, in a fresh \`CLAUDE_PLUGIN_DATA\`):`,
    "  - `codeplumb init` (default precise mode: CodePlumb starts the indexer), under `/usr/bin/time`",
    "  - `codeplumb index --dump --scip <data dir>/scip/<repo>/<lang>.scip`, the graph that is scored (Clojure: `codeplumb index --dump`, which runs clj-kondo again)",
    "- Metrics (spec section 13): edge recall and edge precision of the graph's edges against the edges the index supports, symbol recall, and file coverage (files of the language with a document that is not stale, over the files of the language an indexer can own). Clojure has no SCIP index: its truth is clj-kondo's analysis of every tracked Clojure file (each var usage of a var a repo file defines, from the var it is in or the file, `calls` when the name is called and `references` otherwise), and its documents are the files in the product's clj-kondo cache.",
    `- Bar (confirmed by the maintainer), per language on its worst repo and worst run: edge recall at least ${BAR_RECALL_PERCENT}%, edge precision at least ${BAR_PRECISION_PERCENT}%, file coverage at least ${BAR_FILE_COVERAGE_PERCENT}%, ${BAR_STALE} falsely stale documents, and no repo whose indexer failed (it scores 0).`,
    "",
  );
  out.push("## Verdicts", "");
  const heldOut = results.filter((r) => (r.role ?? "held-out") === "held-out");
  const langs = EVAL_LANGS.filter((l) => heldOut.some((r) => r.lang === l));
  if (langs.length === 0) out.push("- No held-out repo ran; nothing is scored.");
  for (const l of langs)
    out.push(
      `- ${
        langVerdict(
          l,
          heldOut.filter((r) => r.lang === l),
        ).line
      }`,
    );
  // JavaScript has no indexer of its own: the JavaScript files of the TypeScript repos, scored alone.
  const js = jsResults(heldOut);
  if (js.length > 0) out.push(`- ${langVerdict("ts", js, "js (JavaScript files of the ts repos)").line}`);
  out.push("", "## Per repo", "");
  out.push(
    "| Repo | Language | Worst edge recall | Worst edge precision | Worst file coverage | Documents (stale) | Files without a document | Indexer, worst | Total init, worst | Peak RSS, worst | Verdict |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
  );
  const na = (f: Frac | null) => (f ? show(f) : "n/a");
  for (const r of results) {
    const v = repoVerdict(r);
    if (!v.ran) {
      out.push(`| ${r.name} | ${r.lang} | not run | | | | | | | | ${v.reason} |`);
      continue;
    }
    // The run with the most files without a document (the runs of a repo normally agree).
    const worstRun = r.runs
      .filter((x) => x.coverage)
      .reduce((a, b) =>
        (b.coverage as FileCounts).filesWithoutDocument > (a.coverage as FileCounts).filesWithoutDocument
          ? b
          : a,
      );
    const c = worstRun.coverage as FileCounts;
    out.push(
      `| ${r.name} | ${r.lang} | ${na(v.worstRecall)} | ${na(v.worstPrecision)} | ${na(v.worstFileCoverage)} | ${c.documents} (${v.worstStale}) | ${c.filesWithoutDocument} of ${c.filesOfLang} | ${sec(Math.max(...r.runs.map((x) => x.indexerMs ?? 0)))} | ${sec(Math.max(...r.runs.map((x) => x.initWallMs)))} | ${mb(Math.max(...r.runs.map((x) => x.initRssBytes)))} | ${v.met ? "met" : "missed"} |`,
    );
  }
  out.push("", "## Runs", "");
  for (const r of results) {
    out.push(`### ${r.name} (${r.lang}) at ${r.sha}`, "");
    if (r.setup && r.setup.length > 0) {
      out.push("Setup, run in the copy before `init` (no shell):", "");
      for (const argv of r.setup) out.push(`- \`${argv.join(" ")}\``);
      out.push("");
    }
    for (const x of r.runs) {
      const c = x.coverage;
      out.push(
        `- run ${x.run}: indexer ${x.indexerStatus}${x.indexerMs === null ? "" : ` in ${sec(x.indexerMs)}`}; init ${sec(x.initWallMs)}, peak ${mb(x.initRssBytes)}; load average ${x.loadAvg.join(", ")}`,
      );
      const e = x.edges;
      out.push(
        `  - edge recall ${na(e?.edgeRecall ?? null)}; edge precision ${na(e?.edgePrecision ?? null)}; symbol recall ${na(e?.symbolRecall ?? null)}; file coverage ${na(e?.fileCoverage ?? null)}`,
      );
      if (c)
        out.push(
          `  - documents ${c.documents}, stale ${x.scip?.stale ?? "n/a"}; files without a document ${c.filesWithoutDocument} of ${c.filesOfLang}`,
        );
      else out.push("  - no index to score");
      if (x.indexFiles && x.indexFiles > 1) out.push(`  - ${x.indexFiles} index files read`);
      if (x.droppedSymlinks)
        out.push(`  - ${x.droppedSymlinks} dangling symlinks were removed from the copy before init`);
      const others = x.precise.filter((p) => p.lang !== r.lang);
      if (others.length > 0)
        out.push(
          `  - other indexers CodePlumb started: ${others.map((p) => `${p.lang} ${p.status} (${sec(p.ms)})`).join(", ")}`,
        );
      for (const w of x.warnings) out.push(`  - ${w}`);
    }
    out.push("");
  }
  // Only tuning repos (or held-out ones under `--audit-held-out`) carry `errorBuckets`; a default held-out run has none.
  const buckets = new Map<string, BucketCounts>();
  for (const r of results) {
    const b = r.runs.find((x) => x.errorBuckets)?.errorBuckets;
    if (b) buckets.set(r.lang, addBucketCounts(buckets.get(r.lang) ?? emptyBucketCounts(), b));
  }
  if (buckets.size > 0) {
    out.push(
      "## Error buckets",
      "",
      "Why edges are wrong, first run of each repo, summed per language: each false positive (a graph edge the index does not support) and false negative (a truth edge the graph lacks) has one bucket, the first that applies: `stale-or-unindexed`, `missing-node` (false negatives only), `wrong-node`, `edge-kind`, `other`.",
      "",
      ...formatBucketTables(
        INDEXER_LANGS.filter((l) => buckets.has(l)).map((l) => [l, buckets.get(l) as BucketCounts] as const),
      ),
    );
  }
  if (auditResult) out.push(auditResult);
  return `${out.join("\n").trimEnd()}\n`;
}

function toolVersions(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const l of INDEXER_LANGS) {
    const bin = process.env[`CODEPLUMB_SCIP_${l.toUpperCase()}`] || INDEXERS[l].binary;
    const r = spawnSync(bin, ["--version"], { encoding: "utf8", timeout: 120_000 });
    const text = `${r.stdout ?? ""}${r.stderr ?? ""}`.trim().split("\n")[0];
    out[INDEXERS[l].binary] = r.error || r.status !== 0 || !text ? "not available on this machine" : text;
  }
  const kondo = spawnSync(process.env.CODEPLUMB_SCIP_CLOJURE || "clj-kondo", ["--version"], {
    encoding: "utf8",
    timeout: 120_000,
  });
  const kondoText = `${kondo.stdout ?? ""}`.trim().split("\n")[0];
  out["clj-kondo"] =
    kondo.error || kondo.status !== 0 || !kondoText ? "not available on this machine" : kondoText;
  return out;
}

const environment = (): Environment => ({
  machine: `${os.cpus()[0]?.model ?? "unknown CPU"}, ${os.cpus().length} cores, ${Math.round(os.totalmem() / 2 ** 30)} GB, ${os.type()} ${os.release()} ${os.arch()}`,
  node: process.version,
  tools: toolVersions(),
  date: new Date().toLocaleDateString("sv"),
});

/** Adds the "Human audit" section to a report, or replaces the one it has; the rest of the report stays as it is. */
export function withAuditSection(report: string, section: string): string {
  const lines = report.split("\n");
  const start = lines.findIndex((l) => /^## Human audit\s*$/.test(l));
  if (start < 0) return `${report.trimEnd()}${report.trim() ? "\n\n" : ""}${section.trimEnd()}\n`;
  let end = lines.findIndex((l, i) => i > start && /^## /.test(l));
  if (end < 0) end = lines.length;
  const before = lines.slice(0, start).join("\n").trimEnd();
  const after = lines.slice(end).join("\n").trim();
  return `${before}${before ? "\n\n" : ""}${section.trimEnd()}\n${after ? `\n${after}\n` : ""}`;
}

async function main(): Promise<number> {
  try {
    const args = parseArgs(process.argv.slice(2));
    const auditSection = args.auditResult
      ? formatAuditResult(parseAuditResult(readFileSync(resolve(args.auditResult), "utf8")))
      : "";
    if (args.auditResult && args.combine.length === 0) {
      if (args.report) {
        const file = resolve(args.report);
        const existing = existsSync(file) ? readFileSync(file, "utf8") : "";
        writeFileSync(file, withAuditSection(existing, auditSection));
      } else process.stdout.write(auditSection);
      return 0;
    }
    if (args.audit > 0 && !args.report) throw new InputError("--audit needs --report");
    if (args.audit > 0 && args.combine.length > 0)
      throw new InputError("--audit does not work with --combine");
    if (args.combine.length > 0) {
      const results = args.combine.flatMap(
        (f) => JSON.parse(readFileSync(resolve(f), "utf8")) as RepoResult[],
      );
      const order = (r: RepoResult) => (EVAL_LANGS as readonly string[]).indexOf(r.lang) * 1000;
      results.sort((a, b) => order(a) - order(b) || (a.name < b.name ? -1 : 1));
      const text = formatReport(
        results,
        environment(),
        Math.max(...results.map((r) => r.runs.length)),
        auditSection,
        combinedRole(results),
      );
      if (args.report) writeFileSync(resolve(args.report), text);
      else process.stdout.write(text);
      return 0;
    }
    const all = readRepos(args.repos ? resolve(args.repos) : preciseReposPath);
    const ofRole = reposOfRole(all, args.role);
    for (const n of args.only) {
      const r = all.find((x) => x.name === n);
      if (!r) throw new InputError(`unknown repo ${n}`);
      if (!ofRole.includes(r)) throw new InputError(`${n} has role ${r.role}; pass --role ${r.role} or all`);
    }
    const repos = ofRole.filter((r) => args.only.length === 0 || args.only.includes(r.name));
    checkAuditRoles(repos, args.audit, args.auditHeldOut);
    if (!existsSync(cliPath())) throw new InputError(`no CLI at ${cliPath()}; run pnpm build`);
    if (!existsSync("/usr/bin/time")) throw new InputError("/usr/bin/time is needed to read the peak memory");
    const env = environment();
    const results: RepoResult[] = [];
    for (const r of repos) {
      const lang = langOf(r);
      const clone = checkClone(r);
      for (const variant of setupVariants(r, args.bothSetups)) {
        const label = `${r.name}${variant.suffix}`;
        const runs: RunResult[] = [];
        for (let i = 1; i <= args.runs; i++) {
          process.stderr.write(`${label}: run ${i} of ${args.runs}\n`);
          const x = await runOnce(
            r,
            lang,
            clone,
            i,
            args.dropDanglingSymlinks,
            args.audit > 0 ? { n: args.audit, seed: args.seed } : undefined,
            variant.setup,
            collectsErrors(r.role, args.auditHeldOut),
          );
          runs.push(x);
          // No index of the language: another run would fail the same way.
          if (x.coverage === null) break;
        }
        results.push({
          name: `${label}${args.dropDanglingSymlinks ? " (dangling symlinks removed)" : ""}`,
          lang,
          sha: r.sha,
          runs,
          ...(variant.setup ? { setup: r.setup } : {}),
          role: r.role,
        });
      }
    }
    const text = formatReport(results, env, args.runs, auditSection, args.role);
    if (args.report) writeFileSync(resolve(args.report), text);
    else process.stdout.write(text);
    if (args.audit > 0 && args.report) {
      const samples = results.flatMap((x) => x.runs.flatMap((y) => (y.audit ? [y.audit] : [])));
      writeFileSync(auditPath(args.report), formatAudit(samples));
    }
    if (args.json) writeFileSync(resolve(args.json), `${JSON.stringify(results, null, 2)}\n`);
    return 0;
  } catch (err) {
    if (err instanceof InputError) {
      console.error(`eval:precise: ${err.message}`);
      return 2;
    }
    console.error(`eval:precise: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  process.exitCode = await main();
