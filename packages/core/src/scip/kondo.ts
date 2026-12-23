import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { type Form, readForms } from "../lang/clojure/reader.js";
import type { EdgeRecord, SymbolRecord } from "../types.js";
import { DEFAULT_INDEXER_TIMEOUT_MS, STDERR_TAIL_BYTES, scipDirOf } from "./run.js";

/**
 * Precise Clojure edges from clj-kondo's analysis (spec section 11, "Clojure"). clojure-lsp has no SCIP export, so the
 * compiler-grade source for Clojure is `clj-kondo`, run as an external tool like the SCIP indexers (CodePlumb installs
 * none of them). Its analysis output is documented at
 * https://github.com/clj-kondo/clj-kondo/blob/master/analysis/README.md: `var-definitions` (ns, name, filename, row),
 * `var-usages` (from, from-var, to, name, filename, row), `namespace-definitions` and `namespace-usages`.
 *
 * Everything clj-kondo prints is untrusted data. It is read with `JSON.parse` (no hand-written loop, no regular
 * expression over its text), after a hard cap on the size of the output, and each entry is checked field by field;
 * an entry of the wrong shape is skipped and the number of entries is capped.
 */

/** The binary looked up on `PATH`; `CODEPLUMB_SCIP_CLOJURE` names another one. */
export const KONDO_BINARY = "clj-kondo";

/** Output of clj-kondo that is kept: more than this fails the run (the language keeps inferred edges). */
export const KONDO_MAX_OUTPUT_BYTES = 256 * 1024 * 1024;

/** Entries read per analysis list; the rest are dropped. */
export const KONDO_MAX_ENTRIES = 2_000_000;

/** Longest name, namespace or path read from the analysis. */
const MAX_TEXT = 4096;

/** Evidence lines kept per edge, as for SCIP edges. */
const EVIDENCE_CAP = 20;

/** The analysis config: JSON on stdout, no lint findings kept (`^:replace {}` empties the linter table). */
export const KONDO_CONFIG = "{:output {:format :json} :analysis {:arglists true} :linters ^:replace {}}";

export interface KondoVarDef {
  ns: string;
  name: string;
  filename: string;
  row: number;
}
export interface KondoVarUsage {
  from: string;
  /** The var the usage sits in; absent at the top level of a namespace. */
  fromVar?: string;
  to: string;
  name: string;
  filename: string;
  row: number;
  /** The 1-based column of the name (`name-col`, else `col`). */
  col?: number;
}
export interface KondoNsDef {
  name: string;
  filename: string;
}
export interface KondoNsUsage {
  from: string;
  to: string;
  filename: string;
  row: number;
}
export interface KondoAnalysis {
  varDefinitions: KondoVarDef[];
  varUsages: KondoVarUsage[];
  nsDefinitions: KondoNsDef[];
  nsUsages: KondoNsUsage[];
}

const str = (v: unknown): string | undefined =>
  typeof v === "string" && v.length > 0 && v.length <= MAX_TEXT ? v : undefined;
const num = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= 0x7fffffff ? v : undefined;

/** The first `KONDO_MAX_ENTRIES` entries of a list, or none when it is not an array. */
function entries(v: unknown): Record<string, unknown>[] {
  if (!Array.isArray(v)) return [];
  const out: Record<string, unknown>[] = [];
  for (let i = 0; i < v.length && i < KONDO_MAX_ENTRIES; i++) {
    const e: unknown = v[i];
    if (typeof e === "object" && e !== null && !Array.isArray(e)) out.push(e as Record<string, unknown>);
  }
  return out;
}

/**
 * The analysis of a parsed clj-kondo result (`{ analysis: { "var-definitions": [...], ... } }`, the shape of its JSON
 * output). Entries of the wrong shape are skipped; a value that is not that shape at all is an empty analysis.
 */
export function normalizeAnalysis(raw: unknown): KondoAnalysis {
  const out: KondoAnalysis = { varDefinitions: [], varUsages: [], nsDefinitions: [], nsUsages: [] };
  if (typeof raw !== "object" || raw === null) return out;
  const a = (raw as Record<string, unknown>).analysis;
  if (typeof a !== "object" || a === null) return out;
  const m = a as Record<string, unknown>;
  for (const e of entries(m["var-definitions"])) {
    const ns = str(e.ns);
    const name = str(e.name);
    const filename = str(e.filename);
    const row = num(e.row);
    if (ns && name && filename && row !== undefined) out.varDefinitions.push({ ns, name, filename, row });
  }
  for (const e of entries(m["var-usages"])) {
    const from = str(e.from);
    const to = str(e.to);
    const name = str(e.name);
    const filename = str(e.filename);
    const row = num(e.row);
    if (!from || !to || !name || !filename || row === undefined) continue;
    // A name a `ns` form refers (`:require [a.b :refer [f]]`) is an import, not a use: no edge, like an import line.
    if (e.refer === true) continue;
    const fromVar = str(e["from-var"]);
    const nameRow = num(e["name-row"]) ?? row;
    const col = num(e["name-col"]) ?? num(e.col);
    out.varUsages.push({
      from,
      ...(fromVar ? { fromVar } : {}),
      to,
      name,
      filename,
      row: nameRow,
      ...(col !== undefined ? { col } : {}),
    });
  }
  for (const e of entries(m["namespace-definitions"])) {
    const name = str(e.name);
    const filename = str(e.filename);
    if (name && filename) out.nsDefinitions.push({ name, filename });
  }
  for (const e of entries(m["namespace-usages"])) {
    const from = str(e.from);
    const to = str(e.to);
    const filename = str(e.filename);
    const row = num(e.row);
    if (from && to && filename && row !== undefined) out.nsUsages.push({ from, to, filename, row });
  }
  return out;
}

/** Parses the text clj-kondo wrote; null when it is not JSON. */
export function parseKondoOutput(text: string): KondoAnalysis | null {
  if (text.length > KONDO_MAX_OUTPUT_BYTES) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  return normalizeAnalysis(raw);
}

/** The analysis in the shape clj-kondo prints it, so the cache and a fresh run read through `normalizeAnalysis` alike. */
export function toKondoJson(a: KondoAnalysis): { analysis: Record<string, unknown[]> } {
  return {
    analysis: {
      "var-definitions": a.varDefinitions,
      "var-usages": a.varUsages.map((u) => ({
        from: u.from,
        "from-var": u.fromVar,
        to: u.to,
        name: u.name,
        filename: u.filename,
        row: u.row,
        col: u.col,
      })),
      "namespace-definitions": a.nsDefinitions,
      "namespace-usages": a.nsUsages,
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// Source paths

/**
 * True when `p` names a folder inside the repo, as a relative path with no `..` segment and no segment that starts
 * with `-` (clj-kondo would read such a path after `--lint` as an option).
 */
function insideRepo(p: string): boolean {
  if (path.isAbsolute(p) || p.includes("\0")) return false;
  return !p.split(/[\\/]/).some((seg) => seg === ".." || seg.startsWith("-"));
}

/** True when `abs` resolves, through symlinks, to a place inside the real `root`. */
function realInside(root: string, abs: string): boolean {
  try {
    const rel = path.relative(fs.realpathSync(root), fs.realpathSync(abs));
    return rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
  } catch {
    return false;
  }
}

/** The string items of a vector form. */
function strings(f: { t: string; items?: unknown[] } | undefined): string[] {
  if (f?.t !== "vec" || !f.items) return [];
  const out: string[] = [];
  for (const it of f.items as { t: string; text?: string }[]) {
    if (it.t === "str" && typeof it.text === "string") out.push(it.text.slice(1, -1));
  }
  return out;
}

/** The strings of every `key` entry in the maps under `m` (an alias map's `:extra-paths`), one level down. */
function nestedStrings(m: unknown, key: string): string[] {
  const out: string[] = [];
  const f = m as { t?: string; items?: unknown[] } | undefined;
  if (f?.t !== "map" || !f.items) return out;
  for (let k = 1; k < f.items.length; k += 2) {
    const inner = f.items[k] as { t?: string; items?: { t: string; text?: string }[] } | undefined;
    if (inner?.t !== "map" || !inner.items) continue;
    for (let j = 0; j + 1 < inner.items.length; j += 2) {
      const ik = inner.items[j];
      if (ik?.t === "kw" && ik.text === key) out.push(...strings(inner.items[j + 1]));
    }
  }
  return out;
}

/**
 * The source folders a manifest lists, as written; empty when absent: `:paths` and every alias's `:extra-paths` of a
 * `deps.edn`, `:paths` of a `bb.edn`, `:source-paths` of a `shadow-cljs.edn`, or `:source-paths` and `:test-paths` of
 * a `project.clj`.
 */
export function manifestPaths(file: string, text: string): string[] {
  const forms = readForms(text).forms;
  if (file === "project.clj") {
    const p = forms.find(
      (f) => f.t === "list" && f.items[0]?.t === "sym" && f.items[0].name === "defproject",
    );
    if (p?.t !== "list") return [];
    const out: string[] = [];
    let sawSource = false;
    let sawTest = false;
    for (let k = 3; k + 1 < p.items.length; k++) {
      const key = p.items[k];
      if (key?.t === "kw" && (key.text === ":source-paths" || key.text === ":test-paths")) {
        if (key.text === ":source-paths") sawSource = true;
        else sawTest = true;
        out.push(...strings(p.items[k + 1]));
      }
    }
    // Leiningen's default test folder applies when only `:source-paths` is set.
    if (sawSource && !sawTest) out.push("test");
    return out;
  }
  const m = forms[0];
  if (m?.t !== "map") return [];
  const out: string[] = [];
  const wanted = file === "shadow-cljs.edn" ? ":source-paths" : ":paths";
  for (let k = 0; k + 1 < m.items.length; k += 2) {
    const key = m.items[k];
    if (key?.t !== "kw") continue;
    if (key.text === wanted) out.push(...strings(m.items[k + 1]));
    else if (file === "deps.edn" && key.text === ":aliases")
      out.push(...nestedStrings(m.items[k + 1], ":extra-paths"));
  }
  return out;
}

/**
 * The folders (and files) clj-kondo is asked to lint, relative to `root`: for the repo root and each workspace folder in
 * `dirs`, the paths its manifests list (`manifestPaths` of `deps.edn`, `project.clj`, `bb.edn`, `shadow-cljs.edn`),
 * else `src` and `test`, and its `project.clj` itself (Clojure code too). Only paths that exist and stay inside the
 * repo; sorted and unique. Empty when none exists.
 */
export function kondoSourcePaths(root: string, dirs: readonly string[]): string[] {
  const found = new Set<string>();
  for (const dir of new Set([".", ...dirs])) {
    if (!insideRepo(dir)) continue;
    const abs = dir === "." ? root : path.join(root, dir);
    let listed: string[] = [];
    for (const manifest of ["deps.edn", "project.clj", "bb.edn", "shadow-cljs.edn"]) {
      let text: string;
      try {
        text = fs.readFileSync(path.join(abs, manifest), "utf8");
      } catch {
        continue;
      }
      listed = listed.concat(manifestPaths(manifest, text));
      if (manifest === "project.clj") {
        const rel = dir === "." ? manifest : `${dir}/${manifest}`;
        if (realInside(root, path.join(root, rel))) found.add(rel);
      }
    }
    const hasManifest = listed.length > 0;
    for (const p of hasManifest ? listed : ["src", "test"]) {
      if (!insideRepo(p)) continue;
      const rel = path.posix.normalize(dir === "." ? p : `${dir}/${p}`);
      try {
        const full = path.join(root, rel);
        if (fs.statSync(full).isDirectory() && realInside(root, full)) found.add(rel);
      } catch {
        // a listed folder that does not exist is skipped
      }
    }
  }
  return [...found].sort();
}

// ---------------------------------------------------------------------------------------------------------------------
// Running clj-kondo

export type KondoOutcome =
  | { kind: "ok"; analysis: KondoAnalysis }
  | { kind: "missing" }
  | { kind: "failed"; reason: string };

export interface RunKondoOptions {
  root: string;
  /** Folders relative to `root` (from `kondoSourcePaths`); never empty. */
  paths: readonly string[];
  timeoutMs?: number;
  maxOutputBytes?: number;
  env?: NodeJS.ProcessEnv;
}

/**
 * Runs `clj-kondo --lint <paths> --parallel --cache false --config <KONDO_CONFIG>` with the repo as cwd and no shell,
 * and parses stdout. `--cache false` keeps it from writing a `.clj-kondo/.cache` into the tree. clj-kondo exits 2 or
 * 3 when it finds lint problems and still writes the analysis, so exit 0, 2 and 3 with parsable output count; any other code or a signal is a failure. The run
 * has a timeout (killed with its process group) and a cap on stdout; never throws.
 */
export function runKondo(opts: RunKondoOptions): Promise<KondoOutcome> {
  const env = opts.env ?? process.env;
  const binary = env.CODEPLUMB_SCIP_CLOJURE || KONDO_BINARY;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_INDEXER_TIMEOUT_MS;
  const cap = opts.maxOutputBytes ?? KONDO_MAX_OUTPUT_BYTES;
  const args = ["--lint", ...opts.paths, "--parallel", "--cache", "false", "--config", KONDO_CONFIG];
  return new Promise((resolve) => {
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    let child: ReturnType<typeof spawn> | undefined;
    const chunks: Buffer[] = [];
    let size = 0;
    let tail: Buffer = Buffer.alloc(0);
    const kill = (): void => {
      try {
        if (child?.pid !== undefined) process.kill(-child.pid, "SIGKILL");
      } catch {
        child?.kill("SIGKILL");
      }
    };
    const done = (o: KondoOutcome): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(o);
    };
    const fail = (reason: string): void => {
      kill();
      done({
        kind: "failed",
        reason: /heap out of memory|OutOfMemoryError|Killed/.test(tail.toString("utf8"))
          ? "out of memory"
          : reason,
      });
    };
    try {
      child = spawn(binary, args, {
        cwd: opts.root,
        env: { ...env },
        stdio: ["ignore", "pipe", "pipe"],
        shell: false,
        detached: true,
      });
    } catch (err) {
      done((err as NodeJS.ErrnoException).code === "ENOENT" ? { kind: "missing" } : errorOutcome(err));
      return;
    }
    child.stdout?.on("data", (chunk: Buffer) => {
      if (settled) return;
      size += chunk.length;
      if (size > cap) {
        fail(`output over ${cap} bytes`);
        return;
      }
      chunks.push(chunk);
    });
    child.stdout?.on("error", () => {
      // best effort
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      tail = Buffer.concat([tail, chunk]).subarray(-STDERR_TAIL_BYTES);
    });
    child.stderr?.on("error", () => {
      // best effort
    });
    timer = setTimeout(() => fail(`timeout after ${timeoutMs} ms`), timeoutMs);
    child.on("error", (err) => {
      done((err as NodeJS.ErrnoException).code === "ENOENT" ? { kind: "missing" } : errorOutcome(err));
    });
    child.on("close", (code, signal) => {
      if (settled) return;
      if (signal) {
        fail(`signal ${signal}`);
        return;
      }
      if (code !== 0 && code !== 2 && code !== 3) {
        fail(`exit ${code}`);
        return;
      }
      const analysis = parseKondoOutput(Buffer.concat(chunks).toString("utf8"));
      if (analysis) done({ kind: "ok", analysis });
      else fail("unreadable output");
    });
  });
}

const errorOutcome = (err: unknown): KondoOutcome => ({
  kind: "failed",
  reason: err instanceof Error ? err.message : String(err),
});

// ---------------------------------------------------------------------------------------------------------------------
// The cache of the last analysis

/** `<dataDir>/scip/<repo>/clojure.kondo.json`: what working-layer, hook and targeted runs read, as SCIP runs read `*.scip`. */
export function kondoCachePath(dataDir: string, repo: string): string {
  return path.join(scipDirOf(dataDir, repo), "clojure.kondo.json");
}

/** The cache's format; a cache written in another one (before usages kept their column) is not read. */
const KONDO_CACHE_VERSION = 2;

export interface KondoCache {
  /** `files.content_hash` of each analyzed file when the analysis was made; a file whose hash differs is stale. */
  hashes: Record<string, string>;
  analysis: KondoAnalysis;
}

/** Writes the cache through a temporary file and a rename; best effort, never throws. */
export function writeKondoCache(dataDir: string, repo: string, cache: KondoCache): void {
  const file = kondoCachePath(dataDir, repo);
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(
      tmp,
      JSON.stringify({ version: KONDO_CACHE_VERSION, hashes: cache.hashes, ...toKondoJson(cache.analysis) }),
    );
    fs.renameSync(tmp, file);
  } catch {
    // the next full run writes it again
  }
}

/** Reads the cache; null when it is missing, too large or not JSON of that shape. */
export function readKondoCache(dataDir: string, repo: string): KondoCache | null {
  const file = kondoCachePath(dataDir, repo);
  try {
    if (fs.statSync(file).size > KONDO_MAX_OUTPUT_BYTES) return null;
    const raw: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
    if (typeof raw !== "object" || raw === null) return null;
    if ((raw as Record<string, unknown>).version !== KONDO_CACHE_VERSION) return null;
    const h = (raw as Record<string, unknown>).hashes;
    const hashes: Record<string, string> = Object.create(null) as Record<string, string>;
    if (typeof h === "object" && h !== null) {
      for (const [k, v] of Object.entries(h)) if (typeof v === "string") hashes[k] = v;
    }
    return { hashes, analysis: normalizeAnalysis(raw) };
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Mapping to edges

/** What the mapping needs to know of an indexed Clojure file. */
/** The part of a symbol the mapping reads. */
export type KondoSymbol = Pick<SymbolRecord, "id" | "name" | "kind" | "startLine" | "endLine">;

export interface KondoFile {
  id: string;
  symbols: readonly KondoSymbol[];
  /** The file's lines, to tell a call from a use as a value; without them every usage in a var is a call. */
  lines?: readonly string[];
}

/** The threading macros whose steps after the first argument are calls: `(-> x f (g a))` calls f and g. */
const THREADING = new Set(["->", "->>", "some->", "some->>", "cond->", "cond->>"]);

/**
 * Whether the name at `row`, `col` (1-based) is called: it heads a list (`(f a)`, `#(f %)`, `(Foo. x)`, also inside a
 * syntax quote), or it is a step of a threading macro after its first argument (`(-> x f)`). Read with a forward scan
 * from the start of the top-level form (a line that starts with `(`), past strings, characters and `;` comments.
 */
export function clojureCallAt(lines: readonly string[], row: number, col: number): boolean {
  let top = row - 1;
  while (top > 0 && !(lines[top] ?? "").startsWith("(")) top--;
  const text = [...lines.slice(top, row - 1), (lines[row - 1] ?? "").slice(0, col - 1)].join("\n");
  /** The open forms: their head token (`[`/`{` for a vector or map) and how many elements they have had so far. */
  const stack: { head: string; elems: number }[] = [];
  let token = "";
  const element = (): void => {
    const f = stack.at(-1);
    if (f) f.elems++;
  };
  const endToken = (): void => {
    if (token === "") return;
    const f = stack.at(-1);
    if (f && f.elems === 0) f.head = token;
    element();
    token = "";
  };
  for (let i = 0; i < text.length; i++) {
    const ch = text[i] as string;
    if (ch === ";") {
      endToken();
      while (i < text.length && text[i] !== "\n") i++;
    } else if (ch === '"') {
      endToken();
      for (i++; i < text.length && text[i] !== '"'; i++) if (text[i] === "\\") i++;
      if (i >= text.length) return false; // the name sits inside a string
      element();
    } else if (ch === "\\") {
      token += text.slice(i, i + 2); // a character literal: `\(`, `\a`
      i++;
    } else if (ch === "(" || ch === "[" || ch === "{") {
      endToken();
      element();
      stack.push({ head: ch === "(" ? "" : ch, elems: 0 });
    } else if (ch === ")" || ch === "]" || ch === "}") {
      endToken();
      stack.pop();
    } else if (/\s|,/.test(ch)) endToken();
    else token += ch;
  }
  // Prefix characters right before the name (`#(f`, `'(f`, `@f`) are part of no element.
  const inner = stack.at(-1);
  if (!inner || token !== "") return false;
  // The name heads its list (also inside `#(`, `'(`, `` `( ``: the bracket opened right before it).
  if (inner.head === "" && inner.elems === 0) return true;
  // A step of a threading macro: the head is the macro, and the threaded value (its first argument) came already.
  return THREADING.has(inner.head) && inner.elems >= 2;
}

export interface KondoStats {
  /** Files clj-kondo analyzed that are indexed files (their inferred call edges are replaced). */
  files: number;
  edges: number;
  /** Var usages whose target var is not defined in the repo (a library, `clojure.core`), or has no symbol: no edge. */
  external: number;
}

export interface KondoResult {
  edges: Map<string, EdgeRecord[]>;
  stats: KondoStats;
}

const extOf = (p: string): string => p.slice(p.lastIndexOf(".") + 1);

/** The name of the var a symbol stands for: `~2` (a duplicate name suffix) removed, a protocol method by its method name. */
function varName(s: KondoSymbol, interfaces: ReadonlySet<string>): string | null {
  const name = s.name.replace(/~\d{1,9}$/, "");
  if (s.kind !== "method") return name;
  const dot = name.indexOf(".");
  return dot > 0 && interfaces.has(name.slice(0, dot)) ? name.slice(dot + 1) : null;
}

/** The symbol of `file` that holds `row`, the smallest one. */
function innermost(symbols: readonly KondoSymbol[], row: number): KondoSymbol | undefined {
  let best: KondoSymbol | undefined;
  for (const s of symbols) {
    if (
      s.startLine <= row &&
      row <= s.endLine &&
      (!best || s.endLine - s.startLine < best.endLine - best.startLine)
    )
      best = s;
  }
  return best;
}

interface FileIndex {
  file: KondoFile;
  byVar: Map<string, KondoSymbol>;
  /** The symbols that make no var, the `defmethod`s: clj-kondo names no `from-var` for the code in one. */
  varless: KondoSymbol[];
  /** The file's top-level forms, read when a usage needs them. */
  forms?: TopForm[];
}

/** A top-level form of a file: where it is in the text, the rows it covers, and whether it is a `defmethod`. */
interface TopForm {
  s: number;
  e: number;
  startRow: number;
  endRow: number;
  method: boolean;
  /** A `defmethod` is inside it: in a `do`, a `let` or a reader conditional. */
  wraps: boolean;
}

const isMethod = (f: Form): boolean => {
  const head = f.t === "list" ? f.items[0] : undefined;
  return head?.t === "sym" && head.name.startsWith("defmethod");
};

function holdsMethod(f: Form): boolean {
  const stack = [f];
  while (stack.length > 0) {
    const x = stack.pop() as Form;
    if (x !== f && isMethod(x)) return true;
    // One at a time: a spread of a large literal overflows the call stack.
    if (x.t !== "quote" && "items" in x) for (const item of x.items) stack.push(item);
  }
  return false;
}

function topForms(lines: readonly string[]): TopForm[] {
  const text = lines.join("\n");
  const starts = [0];
  for (const line of lines) starts.push((starts.at(-1) as number) + line.length + 1);
  let row = 0;
  const rowOf = (offset: number): number => {
    while (row > 0 && (starts[row] as number) > offset) row--;
    while (row + 1 < starts.length && (starts[row + 1] as number) <= offset) row++;
    return row + 1;
  };
  return readForms(text).forms.map((f) => ({
    s: f.s,
    e: f.e,
    startRow: rowOf(f.s),
    endRow: rowOf(f.e - 1),
    method: isMethod(f),
    wraps: !isMethod(f) && holdsMethod(f),
  }));
}

/**
 * The `defmethod` a usage with no `from-var` is in. By its row, except on a row that holds more than one top-level
 * form: there the usage's column says which form it is in, and without one the usage stays the file's. A column in a
 * form that holds a `defmethod` further in gives it by row again, as symbols have no columns to tell those apart.
 */
function varlessAt(from: FileIndex, row: number, col: number | undefined): KondoSymbol | undefined {
  const byRow = innermost(from.varless, row);
  const lines = from.file.lines;
  if (!byRow || !lines) return byRow;
  from.forms ??= topForms(lines);
  const here = from.forms.filter((f) => f.startRow <= row && row <= f.endRow);
  if (here.length < 2) return byRow;
  if (col === undefined) return undefined;
  let offset = col - 1;
  for (let i = 0; i < row - 1; i++) offset += (lines[i] as string).length + 1;
  const form = here.find((f) => f.s <= offset && offset < f.e);
  if (!form || form.wraps) return byRow;
  if (!form.method) return undefined;
  // Symbols have rows only: the methods that start on one row are told apart by their order.
  const nth = from.forms.filter((f) => f.method && f.startRow === form.startRow).indexOf(form);
  return from.varless.filter((s) => s.startLine === form.startRow)[nth];
}

/**
 * Maps an analysis to edges. `files` holds the indexed Clojure files by repo-relative path (the ones whose content
 * still matches the analysis). A `var-usage` of a var that a repo file defines is a `calls` edge from the var it sits
 * in (`from-var`, else the innermost symbol holding its row) to the symbol of the target var. A usage with no `from-var`
 * is the `defmethod`'s whose rows hold it, else the file's (a top-level form); a usage of a var outside the repo is dropped. A
 * `namespace-usage` of a namespace a repo file defines is an `imports` edge between the two files. Edges are `high`,
 * `source: "scip"`, and are returned for every analyzed file, an empty list included, so the file's inferred `calls`
 * and `references` edges are replaced. A `.cljc` file is analyzed once per platform; equal edges merge.
 */
export function mapKondo(analysis: KondoAnalysis, files: ReadonlyMap<string, KondoFile>): KondoResult {
  const stats: KondoStats = { files: 0, edges: 0, external: 0 };
  const index = new Map<string, FileIndex>();
  for (const [p, file] of files) {
    const interfaces = new Set(file.symbols.filter((s) => s.kind === "interface").map((s) => s.name));
    const byVar = new Map<string, KondoSymbol>();
    const varless: KondoSymbol[] = [];
    for (const s of [...file.symbols].sort((a, b) => a.startLine - b.startLine)) {
      const v = varName(s, interfaces);
      if (v === null) varless.push(s);
      else if (!byVar.has(v)) byVar.set(v, s);
    }
    index.set(p, { file, byVar, varless });
  }
  const analyzed = new Set(analysis.nsDefinitions.map((d) => d.filename));
  const out = new Map<string, Map<string, EdgeRecord>>();
  for (const [p, fi] of index) {
    if (!analyzed.has(p)) continue;
    out.set(fi.file.id, new Map());
    stats.files++;
  }

  // Definitions by `ns/name`; namespaces by name. Several files may define one (clj and cljs of one namespace).
  const defs = new Map<string, KondoVarDef[]>();
  for (const d of analysis.varDefinitions) {
    const k = `${d.ns}/${d.name}`;
    const list = defs.get(k);
    if (list) list.push(d);
    else defs.set(k, [d]);
  }
  const nsFiles = new Map<string, string[]>();
  for (const d of analysis.nsDefinitions) {
    const list = nsFiles.get(d.name);
    if (list) list.push(d.filename);
    else nsFiles.set(d.name, [d.filename]);
  }
  /** The candidate nearest to the file that uses it: the same extension, then `.cljc`, then the first. */
  const pick = <T>(list: readonly T[], filenameOf: (t: T) => string, from: string): T | undefined =>
    list.find((t) => extOf(filenameOf(t)) === extOf(from)) ??
    list.find((t) => extOf(filenameOf(t)) === "cljc") ??
    list[0];

  const add = (
    fileId: string,
    src: string,
    dst: string,
    kind: EdgeRecord["kind"],
    evidence: string,
  ): void => {
    const m = out.get(fileId);
    if (!m) return;
    const key = `${src}\0${dst}\0${kind}`;
    let e = m.get(key);
    if (!e) {
      e = { src, dst, kind, confidence: "high", count: 0, evidence: [], fileId, source: "scip" };
      m.set(key, e);
    }
    e.count++;
    if (e.evidence.length < EVIDENCE_CAP && !e.evidence.includes(evidence)) e.evidence.push(evidence);
  };

  for (const u of analysis.varUsages) {
    const from = index.get(u.filename);
    if (!from || !out.has(from.file.id)) continue;
    const target = pick(defs.get(`${u.to}/${u.name}`) ?? [], (d) => d.filename, u.filename);
    const targetFile = target ? index.get(target.filename) : undefined;
    const dstSym =
      target && targetFile
        ? (targetFile.byVar.get(target.name) ?? innermost(targetFile.file.symbols, target.row))
        : undefined;
    if (!dstSym) {
      stats.external++;
      continue;
    }
    const evidence = `${u.filename}:${u.row}`;
    // A usage that heads a list or is a threading step is a call; a var passed or read as a value is a reference.
    const kind =
      !from.file.lines || u.col === undefined || clojureCallAt(from.file.lines, u.row, u.col)
        ? "calls"
        : "references";
    const caller =
      u.fromVar === undefined
        ? varlessAt(from, u.row, u.col)
        : (from.byVar.get(u.fromVar) ?? innermost(from.file.symbols, u.row));
    if (!caller) {
      add(from.file.id, from.file.id, dstSym.id, kind, evidence);
      continue;
    }
    if (caller.id === dstSym.id) continue;
    add(from.file.id, caller.id, dstSym.id, kind, evidence);
  }

  for (const n of analysis.nsUsages) {
    const from = index.get(n.filename);
    if (!from || !out.has(from.file.id)) continue;
    const dstPath = pick(nsFiles.get(n.to) ?? [], (f) => f, n.filename);
    const dst = dstPath ? index.get(dstPath) : undefined;
    if (!dst || dst.file.id === from.file.id) continue;
    add(from.file.id, from.file.id, dst.file.id, "imports", `${n.filename}:${n.row}`);
  }

  const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
  const edges = new Map<string, EdgeRecord[]>();
  for (const [id, m] of out) {
    const list = [...m.values()].sort(
      (a, b) => cmp(a.src, b.src) || cmp(a.dst, b.dst) || cmp(a.kind, b.kind),
    );
    edges.set(id, list);
    stats.edges += list.length;
  }
  return { edges, stats };
}
