// The edge scorer of the precise proof (spec section 13, "Accuracy metric"). Ground truth is the SCIP index that the
// pinned indexer wrote: every in-scope reference occurrence becomes a truth edge `(src, dst, class)`, and the graph's
// `source: "scip"` edges are compared with those. It shares no code with `packages/core/src/scip/map.ts` on purpose:
// the call rules, the descriptor reading and the source/target choice are written again here, so that a defect of
// `mapScip` cannot also be a defect of the yardstick.
//
// Scope S1 only (symbols: callables and types). Members (S2) are counted and left out until a later slice.
import type { IndexerLang, ScipDocument, ScipOccurrence } from "../packages/core/src/scip/index.js";
import type { Dump, Frac } from "./eval-packs-score.js";
import { frac } from "./eval-packs-score.js";

export type EdgeClass = "invoke" | "type" | "value";
export const EDGE_CLASSES: readonly EdgeClass[] = ["invoke", "type", "value"];

export type OutOfScope = "intra-symbol" | "namespace" | "S2" | "S3" | "external" | "self";

export interface ClassScore {
  truth: number;
  graph: number;
  /** sum of min(truth, graph) over the triples of the class. */
  matched: number;
}

export interface EdgeScore {
  /** matched / truth */
  recall: Frac;
  /** matched / graph */
  precision: Frac;
  byClass: Record<EdgeClass, ClassScore>;
  /** Truth edges whose source came from the syntax tree (no `enclosing_range` in the document), and the total. */
  srcFromTree: Frac;
  truth: number;
  graph: number;
  /** In-scope-looking occurrences left out, by reason. */
  outOfScope: Record<OutOfScope, number>;
  /** S1 definitions of the index that have a node in the graph, over all S1 definitions. */
  symbolRecall: Frac;
}

// `SymbolInformation.Kind` numbers of scip.proto.
const K = {
  Accessor: 72,
  Class: 7,
  Constant: 8,
  Constructor: 9,
  Enum: 11,
  Function: 17,
  Getter: 18,
  Interface: 21,
  Macro: 25,
  Method: 26,
  Module: 29,
  Namespace: 30,
  Package: 35,
  Protocol: 42,
  ProtocolMethod: 68,
  PureVirtualMethod: 69,
  Setter: 45,
  Struct: 49,
  StaticMethod: 81,
  Trait: 53,
  TraitMethod: 70,
  TypeAlias: 55,
  Type: 54,
  Variable: 61,
} as const;
const CALLABLE = new Set<number>([
  K.Accessor,
  K.Constructor,
  K.Function,
  K.Getter,
  K.Macro,
  K.Method,
  K.ProtocolMethod,
  K.PureVirtualMethod,
  K.Setter,
  K.StaticMethod,
  K.TraitMethod,
]);
const TYPE_LIKE = new Set<number>([
  K.Class,
  K.Enum,
  K.Interface,
  K.Protocol,
  K.Struct,
  K.Trait,
  K.TypeAlias,
  K.Type,
]);
const NAMESPACE_KINDS = new Set<number>([K.Module, K.Namespace, K.Package]);

interface Descriptor {
  name: string;
  suffix: "namespace" | "type" | "term" | "method" | "meta" | "macro" | "parameter" | "typeParameter";
}

/** The descriptors of a SCIP symbol string (after its scheme, package manager, package name and version). */
function descriptors(symbol: string): Descriptor[] | undefined {
  if (symbol.startsWith("local ")) return undefined;
  let at = 0;
  for (let field = 0; field < 4; field++) {
    for (;;) {
      const i = symbol.indexOf(" ", at);
      if (i < 0) return undefined;
      at = i + 1;
      if (symbol[i + 1] === " ") {
        at = i + 2;
        continue;
      }
      break;
    }
  }
  const s = symbol.slice(at);
  const out: Descriptor[] = [];
  let i = 0;
  while (i < s.length) {
    const c = s[i];
    if (c === "[" || c === "(") {
      const close = s.indexOf(c === "[" ? "]" : ")", i);
      if (close < 0) return undefined;
      out.push({ name: s.slice(i + 1, close), suffix: c === "[" ? "typeParameter" : "parameter" });
      i = close + 1;
      continue;
    }
    let name = "";
    if (c === "`") {
      i++;
      for (;;) {
        const q = s.indexOf("`", i);
        if (q < 0) return undefined;
        name += s.slice(i, q);
        if (s[q + 1] === "`") {
          name += "`";
          i = q + 2;
          continue;
        }
        i = q + 1;
        break;
      }
    } else {
      const m = /^[A-Za-z0-9_+\-$]+/.exec(s.slice(i));
      if (!m) return undefined;
      name = m[0];
      i += name.length;
    }
    const d = s[i];
    if (d === "/") out.push({ name, suffix: "namespace" });
    else if (d === "#") out.push({ name, suffix: "type" });
    else if (d === ".") out.push({ name, suffix: "term" });
    else if (d === ":") out.push({ name, suffix: "meta" });
    else if (d === "!") out.push({ name, suffix: "macro" });
    else if (d === "(") {
      const close = s.indexOf(").", i);
      if (close < 0) return undefined;
      out.push({ name, suffix: "method" });
      i = close + 1;
    } else return undefined;
    i++;
  }
  return out;
}

const lastSegment = (name: string): string => name.slice(name.lastIndexOf(".") + 1);

/** Converts a column of the document's position encoding into an index into the JavaScript string. */
function unitOffset(line: string, n: number, encoding: number): number {
  if (encoding === 1) return Buffer.from(line, "utf8").subarray(0, n).toString("utf8").length;
  if (encoding === 3) return [...line].slice(0, n).join("").length;
  return n;
}

const GENERIC: Record<string, [string, string]> = {
  ts: ["<", ">"],
  java: ["<", ">"],
  csharp: ["<", ">"],
  go: ["[", "]"],
  rust: ["<", ">"],
};

/** The index just past a balanced `open ... close` group that starts at `at`, or -1. */
function skipGroup(s: string, at: number, open: string, close: string): number {
  let depth = 0;
  for (let i = at; i < s.length; i++) {
    if (s[i] === open) depth++;
    else if (s[i] === close && --depth === 0) return i + 1;
  }
  return -1;
}

/**
 * Whether the token at `[start, end)` of `lines[row]` is the callee of a call, construction, JSX element, decorator or
 * macro invocation. The rules are the language table of the spec, written again here.
 */
export function isInvocation(
  lines: readonly string[],
  row: number,
  start: number,
  end: number,
  lang: IndexerLang,
  path = "",
): boolean {
  const line = lines[row] ?? "";
  const before = line.slice(0, start);
  let rest = line.slice(end);
  if (lang === "python") {
    if (/^\s*@[\w.]*$/.test(before)) return true;
  } else if (lang === "rust") {
    if (/^!\s*[([{]/.test(rest)) return true;
    if (rest.startsWith("::<")) {
      const e = skipGroup(rest, 2, "<", ">");
      if (e >= 0) rest = rest.slice(e);
    }
  } else {
    const g = GENERIC[lang];
    if (g && rest.startsWith(g[0])) {
      const e = skipGroup(rest, 0, g[0], g[1]);
      if (e >= 0) rest = rest.slice(e);
    }
  }
  if (rest.startsWith("(")) return true;
  if (lang === "ts" || lang === "java" || lang === "csharp") {
    if (/\bnew\s+(?:[\w$]+\s*\.\s*)*$/.test(before)) return true;
  }
  if (lang === "ts" && /\.[jt]sx$/.test(path)) {
    if (/(?:^|[^\w$)\]<])<$/.test(before) && /^(?:\s|\/?>|$)/.test(rest)) return true;
  }
  if (rest.trim() === "" && !(lang === "python" && rest.startsWith("\\"))) {
    for (let r = row + 1; r < lines.length; r++) {
      const t = (lines[r] ?? "").trimStart();
      if (t === "") continue;
      return t.startsWith("(");
    }
  }
  return false;
}

interface Def {
  symbol: string;
  occ: ScipOccurrence;
  kind: number;
  /** The dump symbol the definition has, or undefined. */
  node?: Dump["symbols"][number];
}

const within = (r: [number, number, number, number], line: number, col: number): boolean =>
  (line > r[0] || (line === r[0] && col >= r[1])) && (line < r[2] || (line === r[2] && col <= r[3]));
const size = (r: [number, number, number, number]): number => (r[2] - r[0]) * 100000 + (r[3] - r[1]);

const dumpLangOf = (l: IndexerLang): string => (l === "ts" ? "typescript" : l);

const GRAPH_CLASS: Record<string, EdgeClass> = {
  calls: "invoke",
  uses_hook: "invoke",
  renders: "invoke",
  references_type: "type",
  references: "value",
};

/**
 * Scores the `source: "scip"` edges of a dump against the truth edges of an index. `documents` is the index read once;
 * `sourceOf` gives the text of a file of the repo by its relative path (the call rules read the text after the
 * occurrence), `undefined` for a file that is not there.
 */
export async function scoreEdges(
  dump: Dump,
  documents: AsyncIterable<ScipDocument>,
  lang: IndexerLang,
  sourceOf: (path: string) => string | undefined,
): Promise<EdgeScore> {
  const fileByPath = new Map(dump.files.map((f) => [f.path, f]));
  const symbolsByFile = new Map<string, Dump["symbols"]>();
  for (const s of dump.symbols) {
    const list = symbolsByFile.get(s.fileId);
    if (list) list.push(s);
    else symbolsByFile.set(s.fileId, [s]);
  }
  const docs: ScipDocument[] = [];
  const kindOf = new Map<string, number>();
  for await (const d of documents) {
    if (!fileByPath.has(d.path)) continue;
    docs.push(d);
    for (const s of d.symbols) if (s.kind !== 0) kindOf.set(s.symbol, s.kind);
  }

  // Definitions: the first definition occurrence of every non-local symbol, with its dump symbol.
  const defs = new Map<string, Def & { path: string; fileId: string }>();
  const defsByDoc = new Map<string, Def[]>();
  const kindFor = (symbol: string): number => {
    const k = kindOf.get(symbol);
    if (k) return k;
    const d = descriptors(symbol);
    const last = d?.[d.length - 1];
    if (last?.suffix === "method") return K.Method;
    if (last?.suffix === "type") return K.Class;
    return 0;
  };
  for (const doc of docs) {
    const file = fileByPath.get(doc.path);
    if (!file) continue;
    const syms = symbolsByFile.get(file.id) ?? [];
    const list: Def[] = [];
    for (const o of doc.occurrences) {
      if ((o.roles & 1) === 0 || o.symbol === "" || o.symbol.startsWith("local ")) continue;
      if (o.line === o.endLine && o.startCharacter === o.endCharacter) continue;
      const d = descriptors(o.symbol);
      const name = d?.[d.length - 1]?.name;
      const node = syms.find((s) => {
        if (s.startLine !== o.line + 1 || name === undefined) return false;
        const spelled = lastSegment(s.name);
        return spelled === name || (name === "<constructor>" && spelled === "constructor");
      });
      const def: Def = { symbol: o.symbol, occ: o, kind: kindFor(o.symbol), node };
      list.push(def);
      if (!defs.has(o.symbol)) defs.set(o.symbol, { ...def, path: doc.path, fileId: file.id });
    }
    defsByDoc.set(doc.path, list);
  }

  const s1 = (symbol: string, path: string, line: number): boolean => {
    const k = kindFor(symbol);
    if (CALLABLE.has(k) || TYPE_LIKE.has(k)) return true;
    if (k === K.Constant || k === K.Variable) {
      const text = sourceOf(path)?.split(/\r?\n/)[line] ?? "";
      return /=>|\bfunction\b/.test(text);
    }
    return false;
  };

  const outOfScope: Record<OutOfScope, number> = {
    "intra-symbol": 0,
    namespace: 0,
    S2: 0,
    S3: 0,
    external: 0,
    self: 0,
  };
  const truthCount = new Map<string, number>();
  let fromTree = 0;
  let truthTotal = 0;
  const lines = new Map<string, string[]>();
  const linesOf = (path: string, fallback?: string): string[] => {
    let l = lines.get(path);
    if (!l) {
      l = (sourceOf(path) ?? fallback ?? "").split(/\r?\n/);
      lines.set(path, l);
    }
    return l;
  };

  for (const doc of docs) {
    const file = fileByPath.get(doc.path);
    if (!file) continue;
    const docDefs = defsByDoc.get(doc.path) ?? [];
    const enclosed = docDefs.filter((d) => d.occ.enclosing !== undefined && d.node !== undefined);
    const hasEnclosing = docDefs.some((d) => d.occ.enclosing !== undefined);
    const syms = symbolsByFile.get(file.id) ?? [];
    for (const o of doc.occurrences) {
      if (o.symbol === "" || o.symbol.startsWith("local ")) continue;
      if ((o.roles & 1) !== 0 || (o.roles & 2) !== 0) continue;
      const ds = descriptors(o.symbol);
      const last = ds?.[ds.length - 1];
      if (!ds || !last) continue;
      if (last.suffix === "parameter" || last.suffix === "typeParameter" || last.suffix === "meta") {
        outOfScope["intra-symbol"]++;
        continue;
      }
      if (last.suffix === "namespace" || NAMESPACE_KINDS.has(kindOf.get(o.symbol) ?? 0)) {
        outOfScope.namespace++;
        continue;
      }
      const def = defs.get(o.symbol);
      if (!def) {
        outOfScope.external++;
        continue;
      }
      // Defined inside a callable and referenced from the same file: intra-symbol.
      if (ds.slice(0, -1).some((d) => d.suffix === "method") && def.path === doc.path) {
        outOfScope["intra-symbol"]++;
        continue;
      }
      if (!s1(o.symbol, def.path, def.occ.line)) {
        const k = kindFor(o.symbol);
        outOfScope[k === 0 || k === K.Constant || k === K.Variable ? "S3" : "S2"]++;
        continue;
      }
      // The source.
      let src: string;
      let viaTree = false;
      const col = o.startCharacter;
      if (hasEnclosing) {
        let best: Def | undefined;
        for (const d of enclosed) {
          const r = d.occ.enclosing as [number, number, number, number];
          if (!within(r, o.line, col)) continue;
          if (!best || size(r) < size(best.occ.enclosing as [number, number, number, number])) best = d;
        }
        src = best?.node?.id ?? file.id;
      } else {
        viaTree = true;
        let best: Dump["symbols"][number] | undefined;
        for (const s of syms) {
          if (s.startLine > o.line + 1 || s.endLine < o.line + 1) continue;
          if (!best || s.endLine - s.startLine < best.endLine - best.startLine) best = s;
        }
        src = best?.id ?? file.id;
      }
      const dst = def.node?.id ?? `scip:${o.symbol}`;
      if (src === dst) {
        outOfScope.self++;
        continue;
      }
      // The class.
      const ls = linesOf(doc.path, doc.text);
      const text = ls[o.line] ?? "";
      const enc = doc.positionEncoding;
      const start = unitOffset(text, o.startCharacter, enc);
      const end = o.endLine === o.line ? unitOffset(text, o.endCharacter, enc) : text.length;
      let cls: EdgeClass;
      if (isInvocation(ls, o.line, start, end, lang, doc.path)) cls = "invoke";
      else if (TYPE_LIKE.has(kindFor(o.symbol))) cls = "type";
      else cls = "value";
      const key = `${src}\0${dst}\0${cls}`;
      truthCount.set(key, (truthCount.get(key) ?? 0) + 1);
      truthTotal++;
      if (viaTree) fromTree++;
    }
  }

  // The graph side, restricted to edges whose source is in a file of the language.
  const langId = dumpLangOf(lang);
  const fileLang = new Map(dump.files.map((f) => [f.id, f.lang]));
  const symbolLang = new Map(dump.symbols.map((s) => [s.id, fileLang.get(s.fileId)]));
  const graphCount = new Map<string, number>();
  let graphTotal = 0;
  for (const e of dump.edges) {
    if (e.source !== "scip") continue;
    const cls = GRAPH_CLASS[e.kind];
    if (!cls) continue;
    if ((fileLang.get(e.src) ?? symbolLang.get(e.src)) !== langId) continue;
    const key = `${e.src}\0${e.dst}\0${cls}`;
    graphCount.set(key, (graphCount.get(key) ?? 0) + e.count);
    graphTotal += e.count;
  }

  const byClass: Record<EdgeClass, ClassScore> = {
    invoke: { truth: 0, graph: 0, matched: 0 },
    type: { truth: 0, graph: 0, matched: 0 },
    value: { truth: 0, graph: 0, matched: 0 },
  };
  let matched = 0;
  for (const key of new Set([...truthCount.keys(), ...graphCount.keys()])) {
    const t = truthCount.get(key) ?? 0;
    const g = graphCount.get(key) ?? 0;
    const c = byClass[key.slice(key.lastIndexOf("\0") + 1) as EdgeClass];
    c.truth += t;
    c.graph += g;
    c.matched += Math.min(t, g);
    matched += Math.min(t, g);
  }

  let s1Defs = 0;
  let s1Nodes = 0;
  for (const [symbol, d] of defs) {
    if (!s1(symbol, d.path, d.occ.line)) continue;
    s1Defs++;
    if (d.node) s1Nodes++;
  }

  return {
    recall: frac(matched, truthTotal),
    precision: frac(matched, graphTotal),
    byClass,
    srcFromTree: frac(fromTree, truthTotal),
    truth: truthTotal,
    graph: graphTotal,
    outOfScope,
    symbolRecall: frac(s1Nodes, s1Defs),
  };
}
