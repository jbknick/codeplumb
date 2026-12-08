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
// Per run, from `<dataDir>/scip/<repo>/<lang>.scip` and the dump:
//   in-repo references  reference occurrences (not definitions, not imports, not local symbols) whose symbol has a
//                       definition occurrence in a document that is a file of the repo
//   mapped              of those, the ones whose definition CodePlumb maps onto one of its symbols (`mapScip` then makes
//                       them a `source: "scip"` edge, counts them in `otherRefs`, or skips a symbol's own reference)
//   coverage            mapped / in-repo
//   documents           documents of the index that are files of the repo, and how many of them are stale
// plus the indexer's wall time (the `precise:` line of init), the wall time of init and its peak resident memory
// (`/usr/bin/time`, which includes the indexer). The bar is per language: coverage of the worst run of every repo at
// least 97%, and no stale document. A missed bar is a result, not an error.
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
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import os, { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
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

/** The bar of a language (proposed on the issue; the maintainer confirms it). */
export const BAR_COVERAGE_PERCENT = 97;
export const BAR_STALE = 0;
export const BAR_RECALL_PERCENT = 97;
export const BAR_PRECISION_PERCENT = 97;
export const BAR_FILE_COVERAGE_PERCENT = 95;

const SYMBOL_ROLE_DEFINITION = 0x1;
const SYMBOL_ROLE_IMPORT = 0x2;

/** The language id of the index (`files.lang` of the dump) of an indexer language. */
const dumpLangOf = (l: IndexerLang): string => (l === "ts" ? "typescript" : l);

/** The scopes the in-repo references are broken down by. */
export const SCOPES = ["symbols", "members", "moduleData", "intraSymbol", "namespace"] as const;
export type Scope = (typeof SCOPES)[number];

/** `SymbolInformation.Kind` (numeric SCIP kinds) by scope. */
export const SCOPE_KINDS: Record<Scope, readonly number[]> = {
  symbols: [17, 26, 9, 80, 66, 67, 70, 18, 45, 7, 49, 21, 53, 11, 54, 55, 25],
  members: [15, 41, 12, 3, 79],
  moduleData: [8, 61, 82],
  intraSymbol: [37, 58],
  namespace: [30, 29, 35],
};

const scopeOfKind = new Map<number, Scope>(
  SCOPES.flatMap((sc) => SCOPE_KINDS[sc].map((k) => [k, sc] as [number, Scope])),
);

export interface ScopeCount {
  inRepo: number;
  mapped: number;
}

/**
 * The scope of a symbol: by its `SymbolInformation.kind`; when that is 0 (scip-python writes none) or unknown, by the
 * suffix of its last descriptor. A term (`.`) is a member when its definition lies inside a symbol, else module data.
 */
export function scopeOf(kind: number, symbol: string, insideSymbol: boolean): Scope {
  const byKind = scopeOfKind.get(kind);
  if (byKind) return byKind;
  switch (scipDescriptor(symbol)?.suffix) {
    case "method":
    case "type":
    case "macro":
      return "symbols";
    case "term":
      return insideSymbol ? "members" : "moduleData";
    case "parameter":
    case "typeParameter":
    case "meta":
      return "intraSymbol";
    case "namespace":
      return "namespace";
    default:
      return "symbols";
  }
}

export interface Coverage {
  /** Documents of the index that are files of the repo. */
  documents: number;
  inRepo: number;
  mapped: number;
  /** Occurrences behind the `source: "scip"` edges of the dump (what `mapped` turned into edges). */
  edgeOccurrences: number;
  /** Files of the language the graph holds that the index has no document for. */
  filesWithoutDocument: number;
  filesOfLang: number;
  /** In-repo references that were not mapped, by the shape of the symbol's last descriptor and why its definition did not map. */
  shapes: [string, number][];
  /** One example descriptor (the symbol without its package prefix) per shape. */
  examples: Record<string, string>;
  /** In-repo references and mapped ones, by scope of the referenced symbol. */
  scopes: Record<Scope, ScopeCount>;
  /** In-repo references in, or into, documents that the product's `isStale` test rejects (it skips such documents). */
  staleLostRefs: number;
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

const lastSegment = (name: string): string => name.slice(name.lastIndexOf(".") + 1);

type DumpSymbol = Dump["symbols"][number];
const CLASS_LIKE = new Set(["class", "type", "interface", "enum"]);

/** The rule of `mapScip` for a definition (its own copy, so the scorer shares no code with the mapper). */
function matchDefinition(symbols: readonly DumpSymbol[], line: number, name: string): DumpSymbol | undefined {
  const pick = (accept: (s: DumpSymbol) => boolean): DumpSymbol | undefined => {
    let best: DumpSymbol | undefined;
    for (const s of symbols) {
      if (s.startLine > line || s.endLine < line || !accept(s)) continue;
      if (!best || s.endLine - s.startLine < best.endLine - best.startLine) best = s;
    }
    return best;
  };
  const exact = pick((s) => lastSegment(s.name) === name);
  if (exact) return exact;
  if (name === "<constructor>" || name === "<init>" || name === ".ctor") {
    return (
      pick((s) => {
        const parts = s.name.split(".");
        const last = parts[parts.length - 1];
        return last === "constructor" || (parts.length > 1 && last === parts[parts.length - 2]);
      }) ?? pick((s) => CLASS_LIKE.has(s.kind))
    );
  }
  if (name === "<clinit>" || name === ".cctor") return pick((s) => CLASS_LIKE.has(s.kind));
  const accessor = /^<(?:get|set)>(.+)$/.exec(name);
  return accessor ? pick((s) => lastSegment(s.name) === accessor[1]) : undefined;
}

/**
 * Scores one index against the graph of a dump, by reading the documents once. A definition maps the way `mapScip`
 * maps it: onto the innermost symbol of its file whose lines contain it, when the name of the descriptor is the end of
 * the symbol's name. Stale documents are not told apart here (the index's own `stale` count is reported beside the
 * result); their references count as in-repo, so a stale file lowers coverage. A symbol's scope (`scopeOf`) is read
 * from whether any symbol of the graph holds the definition's line, mapped or not, so an unmapped term inside a
 * symbol is a member, not module data.
 */
export async function scoreCoverage(
  dump: Dump,
  documents: AsyncIterable<ScipDocument>,
  lang: IndexerLang,
  sources?: StaleSources,
): Promise<Coverage> {
  const fileByPath = new Map(dump.files.map((f) => [f.path, f]));
  const symbolsByFile = new Map<string, Dump["symbols"]>();
  for (const s of dump.symbols) {
    const list = symbolsByFile.get(s.fileId);
    if (list) list.push(s);
    else symbolsByFile.set(s.fileId, [s]);
  }
  const defined = new Map<string, string>(); // symbol -> "" when mapped, else why not
  const refs = new Map<string, number>();
  const staleRefs = new Map<string, number>(); // references located in a stale document
  const staleDefs = new Set<string>(); // symbols defined in a stale document
  const kinds = new Map<string, number>();
  const insideSymbol = new Map<string, boolean>(); // a symbol of the graph holds the definition's line
  const withDocument = new Set<string>();
  let docs = 0;
  for await (const doc of documents) {
    const file = fileByPath.get(doc.path);
    if (!file) continue;
    docs++;
    withDocument.add(file.id);
    for (const info of doc.symbols) if (info.kind !== 0) kinds.set(info.symbol, info.kind);
    const src = sources?.read(doc.path);
    const stale =
      src !== undefined && sources !== undefined && isStaleDocument(doc, src, sources.indexMtimeMs);
    const symbols = symbolsByFile.get(file.id) ?? [];
    for (const o of doc.occurrences) {
      if (o.symbol === "" || o.symbol.startsWith("local ") || (o.roles & SYMBOL_ROLE_IMPORT) !== 0) continue;
      if ((o.roles & SYMBOL_ROLE_DEFINITION) === 0) {
        refs.set(o.symbol, (refs.get(o.symbol) ?? 0) + 1);
        if (stale) staleRefs.set(o.symbol, (staleRefs.get(o.symbol) ?? 0) + 1);
        continue;
      }
      if (o.line === o.endLine && o.startCharacter === o.endCharacter) continue; // the file's own module symbol
      if (defined.get(o.symbol) === "") continue;
      if (stale) staleDefs.add(o.symbol);
      const name = scipDescriptor(o.symbol)?.name;
      const line = o.line + 1;
      const best = name === undefined ? undefined : matchDefinition(symbols, line, name);
      const contained = symbols.some((s) => s.startLine <= line && s.endLine >= line);
      let why = "";
      if (name === undefined) why = "descriptor not readable";
      else if (!best)
        why = contained
          ? "the symbol of the graph has another name"
          : "no symbol of the graph holds the line";
      defined.set(o.symbol, why);
      insideSymbol.set(o.symbol, contained);
    }
  }
  const scopes = Object.fromEntries(SCOPES.map((sc) => [sc, { inRepo: 0, mapped: 0 }])) as Record<
    Scope,
    ScopeCount
  >;
  let staleLostRefs = 0;
  let inRepo = 0;
  let mapped = 0;
  const shapeCounts = new Map<string, number>();
  const examples: Record<string, string> = {};
  for (const [symbol, n] of refs) {
    const why = defined.get(symbol);
    if (why === undefined) continue;
    inRepo += n;
    // The kind may be told by a document after the one that defines the symbol.
    const sc = scopeOf(kinds.get(symbol) ?? 0, symbol, insideSymbol.get(symbol) === true);
    scopes[sc].inRepo += n;
    if (why === "") scopes[sc].mapped += n;
    staleLostRefs += staleDefs.has(symbol) ? n : (staleRefs.get(symbol) ?? 0);
    if (why === "") mapped += n;
    else {
      const key = `${scipDescriptor(symbol)?.suffix ?? "unreadable"}: ${why}`;
      shapeCounts.set(key, (shapeCounts.get(key) ?? 0) + n);
      examples[key] ??= symbol.split(" ").slice(4).join(" ").slice(0, 120);
    }
  }
  const ofLang = dump.files.filter((f) => f.lang === dumpLangOf(lang));
  return {
    documents: docs,
    inRepo,
    mapped,
    edgeOccurrences: dump.edges.filter((e) => e.source === "scip").reduce((n, e) => n + e.count, 0),
    filesWithoutDocument: ofLang.filter((f) => !withDocument.has(f.id)).length,
    filesOfLang: ofLang.length,
    shapes: [...shapeCounts].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)),
    examples,
    scopes,
    staleLostRefs,
  };
}

export const coverageOf = (c: Pick<Coverage, "inRepo" | "mapped">): Frac => frac(c.mapped, c.inRepo);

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
  coverage: Coverage | null;
  /** The edge scores of the run; absent in result files made before the edge scorer was wired in. */
  edges?: EdgeScores | null;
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
  lang: IndexerLang;
  sha: string;
  runs: RunResult[];
  /** The setup commands that ran in the copy before `init`; absent when none did. */
  setup?: string[][];
  /** The repo's role; absent (old result files) means held-out. */
  role?: RepoRole;
}

export type RepoRole = "tuning" | "held-out";
export type RoleFlag = RepoRole | "all";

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

function langOf(r: Repo): IndexerLang {
  const l = r.lang[0] as string;
  if (r.lang.length !== 1 || !(INDEXER_LANGS as readonly string[]).includes(l))
    throw new InputError(`${r.name}: lang must be one of ${INDEXER_LANGS.join(", ")}`);
  return l as IndexerLang;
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

async function* documentsOfFile(file: string): AsyncGenerator<ScipDocument> {
  for await (const it of readScip(file)) if (it.kind === "document") yield it.document;
}

/** The documents of several index files as one index (the first document of a path wins). */
const documentsOf = (files: string[]): AsyncGenerator<ScipDocument> =>
  mergedDocuments(files.map(documentsOfFile));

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
export function edgeScoresOf(score: EdgeScore, coverage: Coverage, stale: number): EdgeScores {
  const withDocument = Math.max(0, coverage.filesOfLang - coverage.filesWithoutDocument - stale);
  return {
    edgeRecall: score.recall,
    edgePrecision: score.precision,
    symbolRecall: score.symbolRecall,
    fileCoverage: frac(withDocument, coverage.filesOfLang),
  };
}

async function runOnce(
  r: Repo,
  lang: IndexerLang,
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
    const coverage = await scoreCoverage(graph, documentsOf(scipFiles), lang, sources);
    const first = run === 1 && collectErrors;
    const sample = audit !== undefined && first;
    const score = await scoreEdges(
      graph,
      documentsOf(scipFiles),
      lang,
      (path) => sources.read(path)?.text,
      first,
      (doc) => {
        const src = sources.read(doc.path);
        return src !== undefined && isStaleDocument(doc, src, sources.indexMtimeMs);
      },
    );
    const result = {
      ...base,
      ...(score.errors ? { errorBuckets: score.errors.counts } : {}),
      indexFiles: scipFiles.length,
      coverage,
      edges: edgeScoresOf(score, coverage, base.scip?.stale ?? 0),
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
  /** The legacy number: all references, whatever the scope. */
  worstCoverage: Frac | null;
  worstStale: number;
  /** The worst run of each score of the new bar; null when no run has it (a result file of before the scorer). */
  worstRecall: Frac | null;
  worstPrecision: Frac | null;
  worstFileCoverage: Frac | null;
  /** The new bar. */
  met: boolean;
  /** The legacy bar: legacy coverage and no stale document. */
  legacyMet: boolean;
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
      worstCoverage: null,
      worstStale: 0,
      worstRecall: null,
      worstPrecision: null,
      worstFileCoverage: null,
      met: false,
      legacyMet: false,
      reason: `no index: the ${r.lang} indexer ${first?.indexerStatus ?? "did not run"}`,
    };
  }
  const worst = worstOf(scored.map((x) => coverageOf(x.coverage as Coverage)));
  const worstStale = Math.max(0, ...scored.map((x) => x.scip?.stale ?? 0));
  const legacyMet = worst !== null && atLeast(worst, BAR_COVERAGE_PERCENT) && worstStale <= BAR_STALE;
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
    worstCoverage: worst,
    worstStale,
    worstRecall,
    worstPrecision,
    worstFileCoverage,
    met,
    legacyMet,
    reason: "",
  };
}

export interface LangVerdict {
  lang: IndexerLang;
  line: string;
  /** The new bar. */
  met: boolean;
  legacyMet: boolean;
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

export function langVerdict(lang: IndexerLang, repos: RepoResult[]): LangVerdict {
  const vs = repos.map(repoVerdict);
  const ran = vs.filter((v) => v.ran);
  if (ran.length === 0)
    return {
      lang,
      ran: false,
      met: false,
      legacyMet: false,
      line: `${lang}: NOT RUN (${vs.map((v) => `${v.name}: ${v.reason}`).join("; ")})`,
    };
  const stale = Math.max(...ran.map((v) => v.worstStale));
  const unrun = vs.filter((v) => !v.ran);
  const met = ran.every((v) => v.met) && unrun.length === 0;
  const legacyMet = ran.every((v) => v.legacyMet) && unrun.length === 0;
  const measured = ran.every((v) => v.worstRecall !== null);
  const score = (label: string, pick: (v: RepoVerdict) => Frac | null, bar: number): string => {
    const w = worstRepo(ran, pick);
    return `${label} ${w && measured ? `${pct(w[0])} (${w[1]})` : "n/a"}, bar ${bar}%`;
  };
  const worstLegacy = worstRepo(ran, (v) => v.worstCoverage) as [Frac, string];
  const parts = [
    score("recall", (v) => v.worstRecall, BAR_RECALL_PERCENT),
    score("precision", (v) => v.worstPrecision, BAR_PRECISION_PERCENT),
    score("file coverage", (v) => v.worstFileCoverage, BAR_FILE_COVERAGE_PERCENT),
    `stale ${stale}, bar ${BAR_STALE}`,
    ...unrun.map((v) => `${v.name} not run: ${v.reason}`),
  ];
  const verdict = met ? "MET" : measured ? "MISSED" : "NOT MEASURED";
  const legacy = `legacy coverage ${pct(worstLegacy[0])}, bar ${BAR_COVERAGE_PERCENT}%: ${legacyMet ? "MET" : "MISSED"}`;
  return { lang, ran: true, met, legacyMet, line: `${lang}: ${verdict} (${parts.join("; ")}) | ${legacy}` };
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
    "  - `codeplumb index --dump --scip <data dir>/scip/<repo>/<lang>.scip`, the graph that is scored",
    "- Metrics: in-repo references are reference occurrences (no definition, import or local symbol) whose symbol has a definition in a document that is a file of the repo; mapped ones are those whose definition becomes one of CodePlumb's symbols (an edge, an `otherRefs` count, or a symbol's own reference); legacy coverage = mapped / in-repo (all references, whatever the scope of the symbol); the scope table breaks the same references down by what they refer to, and `stale lost` counts those in or into documents that the product skips as stale.",
    `- Bar (proposed; the maintainer confirms it), per language on its worst repo and worst run: edge recall at least ${BAR_RECALL_PERCENT}%, edge precision at least ${BAR_PRECISION_PERCENT}%, file coverage at least ${BAR_FILE_COVERAGE_PERCENT}%, ${BAR_STALE} falsely stale documents, and no repo whose indexer failed (it scores 0). The legacy bar (legacy coverage at least ${BAR_COVERAGE_PERCENT}% and ${BAR_STALE} stale documents) is printed beside it.`,
    "",
  );
  out.push("## Verdicts", "");
  const heldOut = results.filter((r) => (r.role ?? "held-out") === "held-out");
  const langs = INDEXER_LANGS.filter((l) => heldOut.some((r) => r.lang === l));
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
  out.push("", "## Per repo", "");
  out.push(
    "| Repo | Language | Worst edge recall | Worst edge precision | Worst file coverage | Worst legacy coverage | In-repo refs | Documents (stale) | Files without a document | Indexer, worst | Total init, worst | Peak RSS, worst | Verdict |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
  );
  const na = (f: Frac | null) => (f ? show(f) : "n/a");
  for (const r of results) {
    const v = repoVerdict(r);
    if (!v.ran) {
      out.push(`| ${r.name} | ${r.lang} | not run | | | | | | | | | | ${v.reason} |`);
      continue;
    }
    const scored = r.runs.filter((x) => x.coverage);
    const worstRun = scored.reduce((a, b) =>
      coverageOf(a.coverage as Coverage).n * coverageOf(b.coverage as Coverage).d <=
      coverageOf(b.coverage as Coverage).n * coverageOf(a.coverage as Coverage).d
        ? a
        : b,
    );
    const c = worstRun.coverage as Coverage;
    out.push(
      `| ${r.name} | ${r.lang} | ${na(v.worstRecall)} | ${na(v.worstPrecision)} | ${na(v.worstFileCoverage)} | ${show(v.worstCoverage as Frac)} | ${c.inRepo} | ${c.documents} (${v.worstStale}) | ${c.filesWithoutDocument} of ${c.filesOfLang} | ${sec(Math.max(...r.runs.map((x) => x.indexerMs ?? 0)))} | ${sec(Math.max(...r.runs.map((x) => x.initWallMs)))} | ${mb(Math.max(...r.runs.map((x) => x.initRssBytes)))} | ${v.met ? "met" : "missed"} (legacy ${v.legacyMet ? "met" : "missed"}) |`,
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
          `  - legacy coverage ${show(coverageOf(c))}; stale lost refs ${c.staleLostRefs}; documents ${c.documents}, stale ${x.scip?.stale ?? "n/a"}; scip edges' occurrences ${c.edgeOccurrences}; other references ${x.scip?.otherRefs ?? "n/a"}`,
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
    const first = r.runs.find((x) => x.coverage);
    const shapes = first?.coverage?.shapes ?? [];
    if (shapes.length > 0) {
      out.push("", "Unmapped in-repo references, by symbol shape and cause (first run):", "");
      for (const [k, n] of shapes.slice(0, 8))
        out.push(
          `- ${k}: ${n}${first?.coverage?.examples[k] ? `, for example \`${first.coverage.examples[k]}\`` : ""}`,
        );
    }
    if (first?.coverage) {
      out.push("", "In-repo references by scope (first run; mapped / in-repo):", "");
      out.push("| Scope | In-repo refs | Mapped | Coverage |", "| --- | --- | --- | --- |");
      for (const sc of SCOPES) {
        const t = first.coverage.scopes[sc];
        out.push(`| ${sc} | ${t.inRepo} | ${t.mapped} | ${show(frac(t.mapped, t.inRepo))} |`);
      }
      out.push("", `References lost to stale documents (first run): ${first.coverage.staleLostRefs}`);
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
        INDEXER_LANGS.filter((l) => buckets.has(l)).map((l) => [l, buckets.get(l) as BucketCounts]),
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
      const order = (r: RepoResult) => INDEXER_LANGS.indexOf(r.lang) * 1000;
      results.sort((a, b) => order(a) - order(b) || (a.name < b.name ? -1 : 1));
      const text = formatReport(
        results,
        environment(),
        Math.max(...results.map((r) => r.runs.length)),
        auditSection,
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
