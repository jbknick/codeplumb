// The edge scorer of the precise proof (spec section 13, "Accuracy metric"). Ground truth is the SCIP index that the
// pinned indexer wrote: every in-scope reference occurrence becomes a truth edge `(src, dst, class)`, and the graph's
// `source: "scip"` edges are compared with those. It shares no code with `packages/core/src/scip/map.ts` on purpose:
// the call rules, the descriptor reading and the source/target choice are written again here, so that a defect of
// `mapScip` cannot also be a defect of the yardstick.
//
// Scope S1 (symbols: callables and types) and S2 (members: fields, properties, enum members, associated types and static
// fields). A reference to an S2 member is a truth edge to the type that owns it, of class `type`. Other members, constants
// and variables (S3) are counted and left out.
import type { IndexerLang, ScipDocument, ScipOccurrence } from "../packages/core/src/scip/index.js";
import { isJsxPath } from "../packages/core/src/scip/map.js";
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
  /** Every truth occurrence and every graph edge, for the human audit; only when `scoreEdges` is asked for it. */
  sites?: { truth: AuditSite[]; graph: AuditSite[] };
  /** Every false positive and false negative with its bucket; only when sites are collected. */
  errors?: ErrorBuckets;
}

/** One truth occurrence or one graph edge as the audit shows it: where, which edge. */
export interface AuditSite {
  path: string;
  /** 1-based; 0 when the graph edge has no evidence line. */
  line: number;
  src: string;
  dst: string;
  cls: EdgeClass;
  /** Dump ids of the source and target (`src` and `dst` are their readable names); fall back to the names. */
  srcId?: string;
  dstId?: string;
  /** The SCIP symbol of the referenced definition (truth sites only). */
  symbol?: string;
  /** How many occurrences the site stands for (graph edges: the edge's count); default 1. */
  count?: number;
}

// `SymbolInformation.Kind` numbers of scip.proto.
const K = {
  Accessor: 72,
  AssociatedType: 3,
  Class: 7,
  Constant: 8,
  Constructor: 9,
  Enum: 11,
  EnumMember: 12,
  Field: 15,
  Function: 17,
  Getter: 18,
  Interface: 21,
  Macro: 25,
  Method: 26,
  Module: 29,
  Namespace: 30,
  Package: 35,
  Property: 41,
  Protocol: 42,
  ProtocolMethod: 68,
  PureVirtualMethod: 69,
  Setter: 45,
  Struct: 49,
  StaticField: 79,
  StaticMethod: 80,
  StaticProperty: 81,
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
/** The S2 definitions: a reference to one is a reference to the type that owns it. */
const MEMBER_KINDS = new Set<number>([
  K.AssociatedType,
  K.EnumMember,
  K.Field,
  K.Property,
  K.StaticField,
  K.StaticProperty,
]);
const NAMESPACE_KINDS = new Set<number>([K.Module, K.Namespace, K.Package]);

interface Descriptor {
  name: string;
  suffix: "namespace" | "type" | "term" | "method" | "meta" | "macro" | "parameter" | "typeParameter";
}

/**
 * The name inside the `[...]` or `(...)` that opens at `start`, and the index just past its closer. The name is plain
 * characters up to the closer, or wrapped in backticks (a doubled backtick is one backtick, and `]`, `)` are part of
 * the name), in which case the closer must follow the closing backtick. Written again here, not imported (see the header).
 */
function readBracketed(s: string, start: number): { name: string; end: number } | undefined {
  const closer = s[start] === "[" ? "]" : ")";
  let i = start + 1;
  if (s[i] !== "`") {
    const close = s.indexOf(closer, i);
    return close < 0 ? undefined : { name: s.slice(i, close), end: close + 1 };
  }
  i++;
  let name = "";
  for (;;) {
    const q = s.indexOf("`", i);
    if (q < 0) return undefined;
    name += s.slice(i, q);
    if (s[q + 1] === "`") {
      name += "`";
      i = q + 2;
      continue;
    }
    return s[q + 1] === closer ? { name, end: q + 2 } : undefined;
  }
}

/** The descriptors of a SCIP symbol string (after its scheme, package manager, package name and version). */
export function descriptors(symbol: string): Descriptor[] | undefined {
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
      const b = readBracketed(s, i);
      if (!b) return undefined;
      out.push({ name: b.name, suffix: c === "[" ? "typeParameter" : "parameter" });
      i = b.end;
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
  if (lang === "ts" && isJsxPath(path)) {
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
 * Reads several index files as one index (the shards of a language): the documents of each in turn, and the first
 * document of a path wins, as `mapScipFiles` does. A symbol's definition may be in another shard than its reference.
 */
export async function* mergedDocuments(
  parts: Iterable<AsyncIterable<ScipDocument>>,
): AsyncGenerator<ScipDocument> {
  const seen = new Set<string>();
  for (const part of parts)
    for await (const d of part) {
      if (seen.has(d.path)) continue;
      seen.add(d.path);
      yield d;
    }
}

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
  collectSites = false,
  isStale: (doc: ScipDocument) => boolean = () => false,
): Promise<EdgeScore> {
  const fileByPath = new Map(dump.files.map((f) => [f.path, f]));
  const symbolsByFile = new Map<string, Dump["symbols"]>();
  for (const s of dump.symbols) {
    const list = symbolsByFile.get(s.fileId);
    if (list) list.push(s);
    else symbolsByFile.set(s.fileId, [s]);
  }
  const docs: ScipDocument[] = [];
  const staleDocs = new Set<string>();
  const kindOf = new Map<string, number>();
  for await (const d of documents) {
    if (!fileByPath.has(d.path)) continue;
    docs.push(d);
    if (collectSites && isStale(d)) staleDocs.add(d.path);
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

  // The type definition of every descriptor path, to find the owner of a member (the descriptors minus the last).
  const pathKey = (ds: Descriptor[]): string => ds.map((d) => `${d.name}\0${d.suffix}`).join("\u0001");
  const typeByPath = new Map<string, Def & { path: string; fileId: string }>();
  for (const [symbol, d] of defs) {
    const ds = descriptors(symbol);
    if (ds && TYPE_LIKE.has(d.kind)) typeByPath.set(pathKey(ds), d);
  }
  const ownerOf = (symbol: string): (Def & { path: string; fileId: string }) | undefined => {
    const ds = descriptors(symbol);
    return ds && ds.length > 1 ? typeByPath.get(pathKey(ds.slice(0, -1))) : undefined;
  };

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
  const truthSites: AuditSite[] = [];
  const graphSites: AuditSite[] = [];
  const labels = new Map<string, string>();
  const filePathOfNode = new Map<string, string>();
  if (collectSites) {
    for (const f of dump.files) labels.set(f.id, f.path);
    for (const f of dump.files) filePathOfNode.set(f.id, f.path);
    for (const sy of dump.symbols) {
      const p = filePathOfNode.get(sy.fileId);
      if (p !== undefined) filePathOfNode.set(sy.id, p);
    }
    for (const sy of dump.symbols) labels.set(sy.id, sy.name);
  }
  const label = (id: string): string => labels.get(id) ?? id;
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
      // S2: a member stands for its owning type.
      let target: (Def & { path: string; fileId: string }) | undefined = def;
      let memberOwner = false;
      if (!s1(o.symbol, def.path, def.occ.line)) {
        const k = kindFor(o.symbol);
        const owner = MEMBER_KINDS.has(k) ? ownerOf(o.symbol) : undefined;
        if (!owner) {
          outOfScope[k === 0 || k === K.Constant || k === K.Variable ? "S3" : "S2"]++;
          continue;
        }
        target = owner;
        memberOwner = true;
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
      const dst = target.node?.id ?? `scip:${target.symbol}`;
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
      if (memberOwner) cls = "type";
      else if (isInvocation(ls, o.line, start, end, lang, doc.path)) cls = "invoke";
      else if (TYPE_LIKE.has(kindFor(o.symbol))) cls = "type";
      else cls = "value";
      const key = `${src}\0${dst}\0${cls}`;
      truthCount.set(key, (truthCount.get(key) ?? 0) + 1);
      truthTotal++;
      if (viaTree) fromTree++;
      if (collectSites)
        truthSites.push({
          path: doc.path,
          line: o.line + 1,
          src: label(src),
          dst: label(dst),
          cls,
          srcId: src,
          dstId: dst,
          symbol: o.symbol,
        });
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
    if (collectSites) {
      const ev = e.evidence[0];
      const at = ev === undefined ? -1 : ev.lastIndexOf(":");
      const site =
        at > 0 && /^\d+$/.test(ev?.slice(at + 1) ?? "")
          ? { path: (ev as string).slice(0, at), line: Number((ev as string).slice(at + 1)) }
          : { path: filePathOfNode.get(e.src) ?? labels.get(e.src) ?? e.src, line: 0 };
      graphSites.push({
        ...site,
        src: label(e.src),
        dst: label(e.dst),
        cls,
        srcId: e.src,
        dstId: e.dst,
        count: e.count,
      });
    }
  }

  const docPaths = new Set(docs.map((d) => d.path));
  const nodeIds = new Set<string>();
  if (collectSites) {
    for (const f of dump.files) nodeIds.add(f.id);
    for (const sy of dump.symbols) nodeIds.add(sy.id);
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
    ...(collectSites
      ? {
          sites: { truth: truthSites, graph: graphSites },
          errors: bucketErrors(truthSites, graphSites, {
            hasDocument: (path) => docPaths.has(path),
            isStale: (path) => staleDocs.has(path),
            hasNode: (id) => nodeIds.has(id),
          }),
        }
      : {}),
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Error buckets (spec section 13): why an edge is wrong.

export type ErrorBucket = "stale-or-unindexed" | "missing-node" | "wrong-node" | "edge-kind" | "other";
export const ERROR_BUCKETS: readonly ErrorBucket[] = [
  "stale-or-unindexed",
  "missing-node",
  "wrong-node",
  "edge-kind",
  "other",
];

/** One false positive (a graph edge the truth does not have) or false negative (a truth edge the graph lacks). */
export interface BucketedError {
  site: AuditSite;
  bucket: ErrorBucket;
  /** Occurrences of the site that are wrong: the excess of its edge's count on one side over the other. */
  weight: number;
}
export type BucketCounts = Record<ErrorBucket, { fp: number; fn: number }>;
export interface ErrorBuckets {
  fp: BucketedError[];
  fn: BucketedError[];
  counts: BucketCounts;
}
export interface BucketContext {
  /** The index has a document for the file of the dump at this path. */
  hasDocument(path: string): boolean;
  isStale(path: string): boolean;
  /** The id is a file or symbol of the graph dump. */
  hasNode(id: string): boolean;
}

export const emptyBucketCounts = (): BucketCounts =>
  Object.fromEntries(ERROR_BUCKETS.map((b) => [b, { fp: 0, fn: 0 }])) as BucketCounts;

export function addBucketCounts(a: BucketCounts, b: BucketCounts): BucketCounts {
  const out = emptyBucketCounts();
  for (const k of ERROR_BUCKETS) {
    out[k].fp = a[k].fp + b[k].fp;
    out[k].fn = a[k].fn + b[k].fn;
  }
  return out;
}

/**
 * Gives every false positive and false negative exactly one bucket, the first that applies:
 * `stale-or-unindexed` (the source file has no document, or a stale one), `missing-node` (a truth edge whose source or
 * target is no node of the graph), `wrong-node` (the same file and line has an edge of the other side of the same
 * class with another source or target), `edge-kind` (the same source and target exist on the other side with another
 * class), `other`. An edge is matched by (source, target, class); the excess occurrences of a key on one side are its
 * errors.
 */
export function bucketErrors(truth: AuditSite[], graph: AuditSite[], ctx: BucketContext): ErrorBuckets {
  const sid = (s: AuditSite) => s.srcId ?? s.src;
  const did = (s: AuditSite) => s.dstId ?? s.dst;
  const keyOf = (s: AuditSite) => `${sid(s)}\0${did(s)}\0${s.cls}`;
  const pairOf = (s: AuditSite) => `${sid(s)}\0${did(s)}`;
  const total = (sites: AuditSite[]) => {
    const m = new Map<string, number>();
    for (const s of sites) m.set(keyOf(s), (m.get(keyOf(s)) ?? 0) + (s.count ?? 1));
    return m;
  };
  const truthTotal = total(truth);
  const graphTotal = total(graph);
  const index = (sites: AuditSite[]) => {
    const byLine = new Map<string, AuditSite[]>();
    const clsByPair = new Map<string, Set<EdgeClass>>();
    for (const s of sites) {
      if (s.line > 0) {
        const k = `${s.path}\0${s.line}`;
        const l = byLine.get(k);
        if (l) l.push(s);
        else byLine.set(k, [s]);
      }
      const set = clsByPair.get(pairOf(s));
      if (set) set.add(s.cls);
      else clsByPair.set(pairOf(s), new Set([s.cls]));
    }
    return { byLine, clsByPair };
  };
  const truthIndex = index(truth);
  const graphIndex = index(graph);

  const bucketOf = (s: AuditSite, side: "fp" | "fn"): ErrorBucket => {
    if (!ctx.hasDocument(s.path) || ctx.isStale(s.path)) return "stale-or-unindexed";
    if (side === "fn" && !(ctx.hasNode(sid(s)) && ctx.hasNode(did(s)))) return "missing-node";
    const other = side === "fp" ? truthIndex : graphIndex;
    const here = s.line > 0 ? (other.byLine.get(`${s.path}\0${s.line}`) ?? []) : [];
    if (here.some((o) => o.cls === s.cls && (sid(o) !== sid(s) || did(o) !== did(s)))) return "wrong-node";
    const kinds = other.clsByPair.get(pairOf(s));
    if (kinds && [...kinds].some((c) => c !== s.cls)) return "edge-kind";
    return "other";
  };

  const counts = emptyBucketCounts();
  const collect = (
    sites: AuditSite[],
    mine: Map<string, number>,
    theirs: Map<string, number>,
    side: "fp" | "fn",
  ) => {
    const out: BucketedError[] = [];
    // Sites of a key share its excess: the first sites carry it, the rest are matched.
    const left = new Map<string, number>();
    for (const s of sites) {
      const k = keyOf(s);
      const excess = left.get(k) ?? Math.max(0, (mine.get(k) ?? 0) - (theirs.get(k) ?? 0));
      const weight = Math.min(excess, s.count ?? 1);
      left.set(k, excess - weight);
      if (weight === 0) continue;
      const bucket = bucketOf(s, side);
      counts[bucket][side] += weight;
      out.push({ site: s, bucket, weight });
    }
    return out;
  };
  return {
    fp: collect(graph, graphTotal, truthTotal, "fp"),
    fn: collect(truth, truthTotal, graphTotal, "fn"),
    counts,
  };
}

// ---------------------------------------------------------------------------------------------------------------
// The human audit (spec section 13): a seeded sample of truth edges and graph edges, checked by hand.

/** A small seeded generator (mulberry32): the same seed gives the same numbers on every machine. */
export function seededRandom(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** `n` items drawn without replacement (all of them when there are fewer), in the order they were drawn. */
export function drawSample<T>(items: readonly T[], n: number, seed: number): T[] {
  const pool = items.slice();
  const rand = seededRandom(seed);
  const k = Math.min(n, pool.length);
  for (let i = 0; i < k; i++) {
    const j = i + Math.floor(rand() * (pool.length - i));
    [pool[i], pool[j]] = [pool[j] as T, pool[i] as T];
  }
  return pool.slice(0, k);
}

/** The 95% Wilson score interval of `errors` out of `n`, as proportions. */
export function wilson(errors: number, n: number, z = 1.959964): { lower: number; upper: number } {
  if (n <= 0) return { lower: 0, upper: 1 };
  const p = errors / n;
  const z2 = z * z;
  const centre = p + z2 / (2 * n);
  const half = z * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n));
  const denom = 1 + z2 / n;
  return { lower: Math.max(0, (centre - half) / denom), upper: Math.min(1, (centre + half) / denom) };
}

export interface AuditItem {
  /** `path:line` */
  at: string;
  /** The source line, or "" when it could not be read. */
  source: string;
  /** `src -> dst (class)` */
  edge: string;
}
export interface AuditSample {
  repo: string;
  lang: string;
  seed: number;
  n: number;
  truthTotal: number;
  graphTotal: number;
  truth: AuditItem[];
  graph: AuditItem[];
  /** Bucket counts of the repo's errors; with `fpSample` and `fnSample` only when the errors were bucketed. */
  buckets?: BucketCounts;
  /** `n` false positives and `n` false negatives, each with its bucket. */
  fpSample?: ErrorItem[];
  fnSample?: ErrorItem[];
  fpTotal?: number;
  fnTotal?: number;
}
export interface ErrorItem extends AuditItem {
  bucket: ErrorBucket;
  /** The SCIP symbol of the reference (empty for a false positive: the graph keeps none). */
  symbol: string;
  /** The ids of the graph's source and target. */
  srcId: string;
  dstId: string;
}

/** Draws the sample of one repo; `sourceOf` gives the text of a file by its relative path. */
export function buildAuditSample(
  repo: string,
  lang: string,
  sites: { truth: AuditSite[]; graph: AuditSite[] },
  n: number,
  seed: number,
  sourceOf: (path: string) => string | undefined,
  errors?: ErrorBuckets,
): AuditSample {
  const cache = new Map<string, string[]>();
  const item = (s: AuditSite): AuditItem => {
    let ls = cache.get(s.path);
    if (!ls) {
      ls = (sourceOf(s.path) ?? "").split(/\r?\n/);
      cache.set(s.path, ls);
    }
    const text = s.line > 0 ? (ls[s.line - 1] ?? "").trim().replace(/\s+/g, " ").slice(0, 200) : "";
    return {
      at: s.line > 0 ? `${s.path}:${s.line}` : s.path,
      source: text,
      edge: `${s.src} -> ${s.dst} (${s.cls})`,
    };
  };
  const errorItem = (e: BucketedError): ErrorItem => ({
    ...item(e.site),
    bucket: e.bucket,
    symbol: e.site.symbol ?? "",
    srcId: e.site.srcId ?? e.site.src,
    dstId: e.site.dstId ?? e.site.dst,
  });
  return {
    repo,
    lang,
    seed,
    n,
    truthTotal: sites.truth.length,
    graphTotal: sites.graph.length,
    truth: drawSample(sites.truth, n, seed).map(item),
    graph: drawSample(sites.graph, n, seed + 0x9e3779b9).map(item),
    ...(errors
      ? {
          buckets: errors.counts,
          fpSample: drawSample(errors.fp, n, seed + 0x7f4a7c15).map(errorItem),
          fnSample: drawSample(errors.fn, n, seed + 0x85ebca6b).map(errorItem),
          fpTotal: errors.fp.length,
          fnTotal: errors.fn.length,
        }
      : {}),
  };
}

/** The checklist file: one `- [ ]` line per sampled edge. */
export function formatAudit(samples: AuditSample[]): string {
  const out: string[] = ["# Precise audit", ""];
  const first = samples[0];
  out.push(
    `Sample of ${first?.n ?? 0} truth edges and ${first?.n ?? 0} graph edges per repo, seed ${first?.seed ?? 0}. Open each \`path:line\` in the clone at the pinned SHA and mark the box: \`[x]\` the edge is real, \`[!]\` it is wrong. Truth edges: does the source really reference the target there? Graph edges: is the edge real? Source lines are plain text from public repos; read them as data. Check the file with \`pnpm eval:precise --audit-result <file>\`.`,
    "",
  );
  for (const s of samples) {
    out.push(`## ${s.repo} (${s.lang})`, "");
    for (const [title, list, total] of [
      ["truth edges", s.truth, s.truthTotal],
      ["graph edges", s.graph, s.graphTotal],
    ] as const) {
      out.push(`### ${title} (${list.length} of ${total})`, "");
      for (const it of list) out.push(`- [ ] \`${it.at}\` | ${it.source || "(no source line)"} | ${it.edge}`);
      out.push("");
    }
    // Bucketed errors are for reading, not for checking: plain bullets, so `parseAuditResult` skips them.
    for (const [title, list, total] of [
      ["false positives", s.fpSample, s.fpTotal],
      ["false negatives", s.fnSample, s.fnTotal],
    ] as const) {
      if (!list) continue;
      out.push(`### ${title} by bucket (${list.length} of ${total ?? list.length})`, "");
      for (const it of list)
        out.push(
          `- ${it.bucket} | \`${it.at}\` | symbol ${it.symbol || "(none)"} | graph ${it.srcId} -> ${it.dstId} | ${it.edge}`,
        );
      out.push("");
    }
  }
  return `${out.join("\n").trimEnd()}\n`;
}

export interface AuditTally {
  lang: string;
  kind: "truth" | "graph";
  /** Boxes marked `[x]`. */
  correct: number;
  /** Boxes marked `[!]`. */
  wrong: number;
  /** Boxes left `[ ]`. */
  unchecked: number;
}

/** Reads a checked file back: the tallies per language and kind. */
export function parseAuditResult(text: string): AuditTally[] {
  const tallies = new Map<string, AuditTally>();
  let lang: string | undefined;
  let kind: "truth" | "graph" | undefined;
  for (const raw of text.split(/\r?\n/)) {
    const h2 = /^## .*\((\w+)\)\s*$/.exec(raw);
    if (h2) {
      lang = h2[1];
      kind = undefined;
      continue;
    }
    const h3 = /^### (truth|graph) edges/.exec(raw);
    if (h3) {
      kind = h3[1] as "truth" | "graph";
      continue;
    }
    if (/^### /.test(raw)) {
      kind = undefined;
      continue;
    }
    const box = /^- \[( |x|X|!)\] /.exec(raw);
    if (!box || !lang || !kind) continue;
    const key = `${lang}\0${kind}`;
    let t = tallies.get(key);
    if (!t) {
      t = { lang, kind, correct: 0, wrong: 0, unchecked: 0 };
      tallies.set(key, t);
    }
    if (box[1] === " ") t.unchecked++;
    else if (box[1] === "!") t.wrong++;
    else t.correct++;
  }
  return [...tallies.values()];
}

/** The report tables of the error buckets, one per language: bucket, false positives, false negatives, share. */
export function formatBucketTables(byLang: [string, BucketCounts][]): string[] {
  const out: string[] = [];
  for (const [lang, c] of byLang) {
    const all = ERROR_BUCKETS.reduce((n, b) => n + c[b].fp + c[b].fn, 0);
    out.push(
      `### ${lang}`,
      "",
      "| Bucket | False positives | False negatives | Share |",
      "| --- | --- | --- | --- |",
    );
    for (const b of ERROR_BUCKETS) {
      const n = c[b].fp + c[b].fn;
      out.push(
        `| ${b} | ${c[b].fp} | ${c[b].fn} | ${all === 0 ? "n/a" : `${((n * 100) / all).toFixed(1)}%`} |`,
      );
    }
    out.push("");
  }
  return out;
}

/** The report section for a checked file: errors and the 95% Wilson interval per language and kind. */
export function formatAuditResult(tallies: AuditTally[]): string {
  const out: string[] = ["## Human audit", ""];
  if (tallies.length === 0) {
    out.push("No checked entries were found in the audit file.", "");
    return out.join("\n");
  }
  out.push(
    'Entries marked wrong over entries checked, with the 95% Wilson interval of the error rate. 0 errors in 100 gives an upper bound of about 3.7%, so 100 is the smallest sample that supports "at least 96%"; 200 with at most 1 error supports 97%.',
    "",
    "| Language | Sample | Checked | Errors | Error rate | 95% interval | Unchecked |",
    "| --- | --- | --- | --- | --- | --- | --- |",
  );
  const p = (x: number) => `${(x * 100).toFixed(2)}%`;
  for (const t of [...tallies].sort((a, b) =>
    a.lang === b.lang ? (a.kind < b.kind ? -1 : 1) : a.lang < b.lang ? -1 : 1,
  )) {
    const n = t.correct + t.wrong;
    const w = wilson(t.wrong, n);
    out.push(
      `| ${t.lang} | ${t.kind} edges | ${n} | ${t.wrong} | ${n === 0 ? "n/a" : p(t.wrong / n)} | ${n === 0 ? "n/a" : `${p(w.lower)} to ${p(w.upper)}`} | ${t.unchecked} |`,
    );
  }
  out.push("");
  return out.join("\n");
}
