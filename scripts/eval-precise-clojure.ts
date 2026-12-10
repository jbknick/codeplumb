// The Clojure part of eval:precise (spec section 13). Clojure has no SCIP indexer; CodePlumb takes its precise edges
// from clj-kondo (`packages/core/src/scip/kondo.ts`). The truth here is clj-kondo's own analysis of every tracked
// Clojure file of the copy, run by this script, and it is mapped onto the graph by code written apart from the
// product's: the definition a usage names, the node of a definition and call or value (from the source text) are
// decided here, not read from the product.
import { execFileSync, spawnSync } from "node:child_process";
import type { Dump, Frac } from "./eval-packs-score.js";
import { frac } from "./eval-packs-score.js";

/** A var definition of clj-kondo's analysis (the fields the truth reads). */
export interface TruthVarDef {
  ns: string;
  name: string;
  filename: string;
  row: number;
  lang?: string;
  "defined-by"?: string;
}

/** A var usage of clj-kondo's analysis (the fields the truth reads). */
export interface TruthVarUsage {
  from: string;
  "from-var"?: string;
  to: string;
  name: string;
  filename: string;
  row: number;
  col?: number;
  "name-row"?: number;
  "name-col"?: number;
  lang?: string;
  refer?: boolean;
}

export interface KondoTruth {
  varDefinitions: TruthVarDef[];
  varUsages: TruthVarUsage[];
  /** Files with at least one entry in the analysis (a namespace, a var, a usage): the files there is anything to analyze in. */
  files: string[];
}

/** The analysis buckets whose entries name a file. */
export const KONDO_BUCKETS = [
  "var-definitions",
  "var-usages",
  "namespace-definitions",
  "namespace-usages",
] as const;

/** The files that entries of a clj-kondo analysis (its JSON shape) name. */
export function analyzedFiles(analysis: Record<string, unknown> | undefined): Set<string> {
  const out = new Set<string>();
  for (const b of KONDO_BUCKETS) {
    const list = analysis?.[b];
    if (!Array.isArray(list)) continue;
    for (const e of list) {
      const f = (e as { filename?: unknown } | null)?.filename;
      if (typeof f === "string") out.add(f);
    }
  }
  return out;
}

const KONDO_CONFIG = "{:output {:format :json} :analysis {:arglists true} :linters ^:replace {}}";

/**
 * clj-kondo's analysis of every tracked `.clj`, `.cljs` and `.cljc` file of `root`, run with `root` as the working
 * directory (so the repo's `.clj-kondo` configuration applies, as for the product). The binary is
 * `CODEPLUMB_SCIP_CLOJURE` or `clj-kondo` on PATH. Exit codes 0, 2 and 3 (lint findings) count.
 */
export function kondoTruth(root: string): KondoTruth {
  const files = execFileSync("git", ["-C", root, "ls-files", "-z", "--", "*.clj", "*.cljs", "*.cljc"], {
    encoding: "utf8",
    maxBuffer: 1 << 28,
  })
    .split("\0")
    .filter(Boolean);
  if (files.length === 0) return { varDefinitions: [], varUsages: [], files: [] };
  const bin = process.env.CODEPLUMB_SCIP_CLOJURE || "clj-kondo";
  const r = spawnSync(bin, ["--lint", ...files, "--parallel", "--cache", "false", "--config", KONDO_CONFIG], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 1 << 30,
    timeout: 1_800_000,
  });
  if (r.error || ![0, 2, 3].includes(r.status ?? -1))
    throw new Error(`clj-kondo (truth) failed: ${r.error?.message ?? `exit ${r.status}`}`);
  const json = JSON.parse(r.stdout) as {
    analysis?: { "var-definitions"?: TruthVarDef[]; "var-usages"?: TruthVarUsage[] };
  };
  return {
    varDefinitions: json.analysis?.["var-definitions"] ?? [],
    varUsages: json.analysis?.["var-usages"] ?? [],
    files: [...analyzedFiles(json.analysis)],
  };
}

/** Threading macros: a name after the threaded value is called. */
const THREADING = new Set(["->", "->>", "some->", "some->>", "cond->", "cond->>"]);

/**
 * Whether the name at `row`/`col` (1-based) is called: it heads a list (`(f x)`, `#(f %)`), or it is a step of a
 * threading macro after the threaded value. The text from the start of the top-level form (the last line before it
 * that starts with `(`) up to the name is read, past strings, characters and `;` comments.
 */
export function calledAt(lines: readonly string[], row: number, col: number): boolean {
  let start = row - 1;
  while (start > 0 && lines[start]?.[0] !== "(") start--;
  const text = lines
    .slice(start, row - 1)
    .concat([(lines[row - 1] ?? "").slice(0, col - 1)])
    .join("\n");
  const forms: string[][] = [];
  let token = "";
  const push = (t: string): void => {
    forms.at(-1)?.push(t);
  };
  const flush = (): void => {
    if (token) push(token);
    token = "";
  };
  for (let k = 0; k < text.length; k++) {
    const c = text[k] as string;
    if (c === ";") {
      flush();
      while (k < text.length && text[k] !== "\n") k++;
    } else if (c === '"') {
      flush();
      for (k++; k < text.length && text[k] !== '"'; k++) if (text[k] === "\\") k++;
      if (k >= text.length) return false;
      push("<string>");
    } else if (c === "\\") {
      token += text.slice(k, k + 2);
      k++;
    } else if ("([{".includes(c)) {
      flush();
      push("<form>");
      forms.push(c === "(" ? [] : ["<collection>"]);
    } else if (")]}".includes(c)) {
      flush();
      forms.pop();
    } else if (/[\s,]/.test(c)) flush();
    else token += c;
  }
  const form = forms.at(-1);
  if (!form || token) return false;
  if (form.length === 0) return true;
  return THREADING.has(form[0] as string) && form.length >= 2;
}

export interface ClojureScore {
  recall: Frac;
  precision: Frac;
  /** Var definitions (not a `declare`) in files of the graph that have a node. */
  symbolRecall: Frac;
  /** Usages from a file the graph does not hold. */
  notInGraph: number;
  /** Usages of a var no repo file defines. */
  external: number;
}

const DECLARE = new Set(["clojure.core/declare", "cljs.core/declare"]);

/** The platform of a definition or usage: kondo's `lang` (in a `.cljc` file), else by the file's extension. */
const platform = (x: { lang?: string; filename: string }): string =>
  x.lang ?? (x.filename.endsWith(".cljs") ? "cljs" : "clj");

/**
 * Scores the Clojure edges of a graph against clj-kondo's analysis. Truth, per usage (counted per usage, as graph edges
 * count theirs):
 * - target: the definition of `to/name`, never a `declare` when another exists, of the usage's platform when one is
 *   (a ClojureScript file uses the Clojure namespace's macros otherwise); its node is the symbol of its file that
 *   starts on its row with its name, else one with its name around its row, else one that starts on its row;
 * - source: the definition of the usage's `from-var` in the usage's own file, its node found the same way; with no
 *   `from-var`, the file;
 * - class: `calls` when the name is called (`calledAt`), else `references`.
 * A usage whose source or target has no node stays in the truth, unmatched (the SCIP scorer's missing-node rule).
 * The graph side is every `calls` and `references` edge whose two ends are in Clojure files, counted by `count`.
 */
export function scoreClojure(
  dump: Dump,
  truth: KondoTruth,
  read: (path: string) => string | undefined,
): ClojureScore {
  const fileId = new Map(dump.files.map((f) => [f.path, f.id]));
  const clojureFiles = new Set(dump.files.filter((f) => f.lang === "clojure").map((f) => f.id));
  const symbolsOf = new Map<string, Dump["symbols"]>();
  for (const s of dump.symbols) {
    const list = symbolsOf.get(s.fileId);
    if (list) list.push(s);
    else symbolsOf.set(s.fileId, [s]);
  }
  const lastName = (n: string): string => n.slice(Math.max(n.lastIndexOf("/"), n.lastIndexOf(".")) + 1);
  const nodeOf = (d: TruthVarDef): string | undefined => {
    const id = fileId.get(d.filename);
    if (!id) return undefined;
    const list = symbolsOf.get(id) ?? [];
    const name = String(d.name);
    return (
      list.find((s) => s.startLine === d.row && lastName(s.name) === name) ??
      list.find((s) => lastName(s.name) === name && s.startLine <= d.row && s.endLine >= d.row) ??
      list.find((s) => s.startLine === d.row)
    )?.id;
  };
  const defs = new Map<string, TruthVarDef[]>();
  for (const d of truth.varDefinitions) {
    const k = `${d.ns}/${d.name}`;
    const list = defs.get(k);
    if (list) list.push(d);
    else defs.set(k, [d]);
  }
  const definition = (key: string, at: TruthVarUsage, sameFile: boolean): TruthVarDef | undefined => {
    let list = defs.get(key) ?? [];
    const real = list.filter((d) => !DECLARE.has(d["defined-by"] ?? ""));
    if (real.length > 0) list = real;
    if (sameFile) return list.find((d) => d.filename === at.filename) ?? list[0];
    return list.find((d) => platform(d) === platform(at)) ?? list[0];
  };

  const lines = new Map<string, string[]>();
  const linesOf = (p: string): string[] => {
    let l = lines.get(p);
    if (!l) {
      l = (read(p) ?? "").split("\n");
      lines.set(p, l);
    }
    return l;
  };
  const bump = (m: Map<string, number>, k: string, n = 1): void => {
    m.set(k, (m.get(k) ?? 0) + n);
  };
  const truthEdges = new Map<string, number>();
  let notInGraph = 0;
  let external = 0;
  for (const u of truth.varUsages) {
    if (u.refer) continue;
    const target = definition(`${u.to}/${u.name}`, u, false);
    if (!target) {
      external++;
      continue;
    }
    const file = fileId.get(u.filename);
    if (!file) {
      notInGraph++;
      continue;
    }
    const dst = nodeOf(target);
    let src: string | undefined = file;
    if (u["from-var"] !== undefined) {
      const own = definition(`${u.from}/${u["from-var"]}`, u, true);
      src = own ? nodeOf(own) : undefined;
    }
    if (src !== undefined && src === dst) continue;
    const cls = calledAt(linesOf(u.filename), u["name-row"] ?? u.row, u["name-col"] ?? u.col ?? 1)
      ? "calls"
      : "references";
    if (src === undefined || dst === undefined) {
      bump(truthEdges, `?${u.filename}:${u.row}:${u.from}/${u["from-var"] ?? ""}->${u.to}/${u.name}\0${cls}`);
      continue;
    }
    bump(truthEdges, `${src}\0${dst}\0${cls}`);
  }

  const fileOfNode = new Map(dump.symbols.map((s) => [s.id, s.fileId]));
  const inClojure = (id: string): boolean => clojureFiles.has(fileOfNode.get(id) ?? id);
  const graphEdges = new Map<string, number>();
  for (const e of dump.edges) {
    if ((e.kind !== "calls" && e.kind !== "references") || !inClojure(e.src) || !inClojure(e.dst)) continue;
    const n = e.count ?? 1;
    bump(graphEdges, `${e.src}\0${e.dst}\0${e.kind}`, n);
  }
  let matched = 0;
  let t = 0;
  let g = 0;
  for (const k of new Set([...truthEdges.keys(), ...graphEdges.keys()])) {
    const x = truthEdges.get(k) ?? 0;
    const y = graphEdges.get(k) ?? 0;
    t += x;
    g += y;
    matched += Math.min(x, y);
  }

  const seen = new Set<string>();
  let defsInGraph = 0;
  let defsWithNode = 0;
  for (const d of truth.varDefinitions) {
    if (DECLARE.has(d["defined-by"] ?? "") || !fileId.has(d.filename)) continue;
    const k = `${d.filename}\0${d.ns}/${d.name}`;
    if (seen.has(k)) continue;
    seen.add(k);
    defsInGraph++;
    if (nodeOf(d)) defsWithNode++;
  }
  return {
    recall: frac(matched, t),
    precision: frac(matched, g),
    symbolRecall: frac(defsWithNode, defsInGraph),
    notInGraph,
    external,
  };
}
