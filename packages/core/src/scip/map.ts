import { createHash } from "node:crypto";
import fs from "node:fs";
import { isAbsolute, posix, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { langIdByExtension } from "../lang/langs.js";
import { dialectOf } from "../lang/typescript/dialect.js";
import type { EdgeKind, EdgeRecord, SymbolKind } from "../types.js";
import {
  type PositionEncoding,
  readScip,
  type ScipDocument,
  type ScipOccurrence,
  SYMBOL_ROLE_DEFINITION,
  SYMBOL_ROLE_IMPORT,
} from "./read.js";

/** Evidence strings (`path:line`) kept per edge, the same cap as the inferred edges (spec section 7). */
const EVIDENCE_CAP = 20;

/** The edge kinds that precise mode writes for a file the index covers; the inferred edges of these kinds are dropped. */
export const SCIP_EDGE_KINDS: readonly EdgeKind[] = [
  "calls",
  "renders",
  "uses_hook",
  "references_type",
  "references",
];

/** What the mapping needs to know of a file of the repo. */
export interface ScipSourceFile {
  id: string;
  source: string;
  /** sha256 of the file's bytes (the `files.content_hash` the indexer computed). */
  contentHash: string;
  /** Modification time of the working file, in ms (0 when unknown, as for in-memory text). */
  mtimeMs: number;
  symbols: { id: string; name: string; kind: SymbolKind; startLine: number; endLine: number }[];
}

export interface ScipStats {
  /** Documents of the index that are files of the repo (covered or stale). */
  documents: number;
  /** Edges written from the index. */
  edges: number;
  /** Occurrences of non-local symbols that map to no CodePlumb symbol and have no owner: `external` + `unmodeled` (kept for one release). */
  unmapped: number;
  /** References to a symbol with no definition in any index (a package that is not in the repo, a built-in). */
  external: number;
  /** Definitions in the repo with no node of their own and no containing symbol, and the references to such symbols. */
  unmodeled: number;
  /** References to a member (a definition attributed to its owner) whose owner is function-like: no edge. */
  memberRefs: number;
  /** Documents that were ignored because their file is not the file that was indexed. */
  stale: number;
  /** References to a symbol of the repo that are no call, construction, render or type reference (a read of a value, an import): no edge. */
  otherRefs: number;
  /** Documents of a later index that were ignored because an earlier index already has a document for their path (several indexes). */
  overlap: number;
  /** Inferred edges kept in files the index covers because the index did not resolve them (`withScipEdges`). */
  kept: number;
}

/** A node the index gives a file where its parser found none (`madeSymbols`): an item a Rust macro call makes. */
export interface ScipMadeSymbol {
  id: string;
  name: string;
  kind: SymbolKind;
  startLine: number;
  endLine: number;
}

export interface ScipResult {
  /** For every file the index covers (a document that is not stale), the edges written from it, sorted. */
  edges: Map<string, EdgeRecord[]>;
  stats: ScipStats;
  /**
   * For a file the index covers, what the index says about each name it uses, keyed `<line> <name>` (1-based line):
   * true when every occurrence of that name on that line resolved (to a definition of the repo, a binding of the file
   * or a package that is not the repo's), false when one did not (`withScipEdges`).
   */
  sites?: Map<string, Map<string, boolean>>;
  /** For a file the index covers, the nodes it adds (`madeSymbols`), in the order of their definitions; absent when none. */
  symbols?: Map<string, ScipMadeSymbol[]>;
}

export function emptyStats(): ScipStats {
  return {
    documents: 0,
    edges: 0,
    unmapped: 0,
    external: 0,
    unmodeled: 0,
    memberRefs: 0,
    stale: 0,
    otherRefs: 0,
    overlap: 0,
    kept: 0,
  };
}

/**
 * Merges the results of several indexes read in list order. For a file already covered by an earlier index the later
 * index's edges are ignored and counted in `overlap` (and not in `edges`); the other stats are summed.
 */
export function mergeScipResults(results: readonly ScipResult[]): ScipResult {
  const edges = new Map<string, EdgeRecord[]>();
  const symbols = new Map<string, ScipMadeSymbol[]>();
  const sites = new Map<string, Map<string, boolean>>();
  const stats = emptyStats();
  for (const r of results) {
    for (const [id, names] of r.sites ?? []) if (!edges.has(id) && !sites.has(id)) sites.set(id, names);
    for (const [id, list] of r.symbols ?? []) if (!edges.has(id) && !symbols.has(id)) symbols.set(id, list);
    stats.documents += r.stats.documents;
    stats.edges += r.stats.edges;
    stats.unmapped += r.stats.unmapped;
    stats.external += r.stats.external;
    stats.unmodeled += r.stats.unmodeled;
    stats.memberRefs += r.stats.memberRefs;
    stats.stale += r.stats.stale;
    stats.otherRefs += r.stats.otherRefs;
    stats.overlap += r.stats.overlap;
    for (const [id, list] of r.edges) {
      if (edges.has(id)) {
        stats.overlap += list.length;
        stats.edges -= list.length;
      } else {
        edges.set(id, list);
      }
    }
  }
  return { edges, stats, sites, ...(symbols.size > 0 ? { symbols } : {}) };
}

/**
 * Drops, in place, every edge whose source or target is not in `known` (the ids of the files and symbols of the index
 * being built), and corrects the edge count. A SCIP file made from another state of the tree cannot add a name this way.
 */
export function restrictScipEdges(result: ScipResult, known: ReadonlySet<string>): void {
  let dropped = 0;
  for (const [id, list] of result.edges) {
    const kept = list.filter((e) => known.has(e.src) && known.has(e.dst));
    dropped += list.length - kept.length;
    result.edges.set(id, kept);
  }
  result.stats.edges -= dropped;
}

/** What an index says about one file it covers, for `withScipEdges`. */
export interface ScipFileKnowledge {
  /** The file's `ScipResult.sites`. */
  sites: ReadonlyMap<string, boolean>;
  /** Whether the index covers the file of this id; an edge into a file it does not cover cannot come from it. */
  covers: (fileId: string) => boolean;
}

/** The name the source spells for the target of an edge: the last segment of its symbol name, a constructor its owner's. */
function spelledName(symbolId: string): string {
  const parts = symbolId
    .slice(symbolId.indexOf("#") + 1)
    .replace(/~\d+$/, "")
    .split(".");
  if (parts.length > 1 && parts[parts.length - 1] === "constructor") parts.pop();
  return (parts[parts.length - 1] as string).replace(/!$/, "");
}

/** Whether the index answered every site of an inferred edge: then it knows better than the inferred edge. */
function answered(edge: EdgeRecord, known: ScipFileKnowledge): boolean {
  if (!known.covers(`file:${edge.dst.slice(edge.dst.indexOf(":") + 1, edge.dst.indexOf("#"))}`)) return false;
  const name = spelledName(edge.dst);
  const lines = edge.evidence.flatMap((e) => /:(\d+)$/.exec(e)?.[1] ?? []);
  return lines.length > 0 && lines.every((line) => known.sites.get(`${line} ${name}`) === true);
}

/**
 * The edges of a file the index covers: the edges from the index, plus its inferred edges of the other kinds, plus
 * those inferred edges of `SCIP_EDGE_KINDS` the index cannot speak for. Such an edge is dropped when the index has an
 * edge between the same two nodes, or resolved the target's name at every line of the edge to something else. It is
 * kept (and counted in `kept`) when the index did not resolve the reference: an import it could not follow to a file of
 * the repo, or no occurrence at all. Without `known` (clj-kondo) every inferred edge of those kinds is dropped.
 */
export function withScipEdges(
  inferred: EdgeRecord[],
  scip: EdgeRecord[],
  known?: ScipFileKnowledge,
): { edges: EdgeRecord[]; kept: number } {
  const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
  const pairs = new Set(scip.map((e) => `${e.src}\0${e.dst}`));
  let kept = 0;
  const rest = inferred.filter((e) => {
    if (!SCIP_EDGE_KINDS.includes(e.kind)) return true;
    if (!known || pairs.has(`${e.src}\0${e.dst}`) || answered(e, known)) return false;
    kept++;
    return true;
  });
  const edges = [...rest, ...scip].sort(
    (a, b) => cmp(a.src, b.src) || cmp(a.dst, b.dst) || cmp(a.kind, b.kind),
  );
  return { edges, kept };
}

/**
 * The folder, relative to `root` and with `/` separators ("" for the root itself), that an index's document paths are
 * relative to: its `metadata.project_root` (a `file://` URL). Undefined when `root` is not given, the URL is not a
 * local folder, or that folder is not inside `root` (an index made elsewhere): the paths are then used as written.
 */
function projectPrefix(projectRoot: string, root: string | undefined): string | undefined {
  if (root === undefined || !projectRoot.startsWith("file:")) return undefined;
  // A symlinked temp or home folder (macOS /var -> /private/var) makes one directory two spellings.
  const real = (d: string): string => {
    try {
      return fs.realpathSync(d);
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

const TYPE_LIKE: ReadonlySet<SymbolKind> = new Set(["class", "interface", "type", "enum"]);

/**
 * The symbols a reference inside belongs to: those whose lines hold code that runs, and types, whose bodies hold field
 * and property types, base types, annotations, initializers and members. A method inside a class is smaller, so a
 * reference in a method still belongs to the method.
 */
const SOURCE_KINDS: ReadonlySet<SymbolKind> = new Set([
  "function",
  "method",
  "component",
  "hook",
  "const",
  ...TYPE_LIKE,
]);
const FUNCTION_LIKE: ReadonlySet<SymbolKind> = new Set(["function", "method", "component", "hook"]);

/** How the source text uses a name at an occurrence. SCIP has no role for a call, so the text around the range says. */
export interface Use {
  /** The range directly follows `<` or `</`. */
  tag: boolean;
  /** The range is a call: followed by `(` (past generic arguments), a Rust macro bang, or a Python decorator. */
  called: boolean;
  /** The range is preceded by `new ` (TypeScript, Java, C#), or is a called type in Python. */
  constructed: boolean;
}

const ANGLE = "<[^()<>]*(?:<[^()<>]*>[^()<>]*)*>";
const SQUARE = "\\[[^\\[\\]]*(?:\\[[^\\[\\]]*\\][^\\[\\]]*)*\\]";

interface CallRules {
  /** What may sit between the name and the `(`: generic arguments. */
  generic: RegExp;
  /** `name!` followed by `(`, `[` or `{` is a call. */
  macro?: boolean;
  /** A name preceded on its line only by `@` and dotted names is a call. */
  decorator?: boolean;
  /** `new ` before the range constructs. */
  newKeyword?: boolean;
  /** A type-like target that is called is a construction. */
  callConstructs?: boolean;
  /** Rust: a called name that starts a pattern (`let Foo(x) =`, `Foo(x) =>`, a parameter `Foo(x): Foo`) is no call. */
  patterns?: boolean;
}

/** The index just past the group that opens at `open` (`(`, `[` or `{`), or -1 when it does not close on the line. */
function groupEnd(text: string, open: number): number {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    const ch = text[i];
    if (ch === "(" || ch === "[" || ch === "{") depth++;
    else if (ch === ")" || ch === "]" || ch === "}") {
      depth--;
      if (depth === 0) return i + 1;
    }
  }
  return -1;
}

/**
 * Rust: the name before `after` (which starts at its `(`) is the head of a pattern rather than of an expression: it
 * follows `let` with no `=` yet, or `for` with no `in` yet, or its group is followed by `=>`, a match guard `if`, an
 * or-pattern `|` or a parameter's `:`.
 */
function rustPattern(before: string, after: string): boolean {
  if (/(?:^|[^\w$])let\s(?:[^=]|=[=>])*$/.test(before)) return true;
  if (/(?:^|[^\w$])for\s(?:(?!\sin\s).)*$/.test(before)) return true;
  const close = groupEnd(after, after.indexOf("("));
  if (close < 0) return false;
  const head = /^\s*(?:=>|if\s|\|(?!\|)|:(?!:))/;
  if (head.test(after.slice(close))) return true;
  // A pattern nested in others (`Some(Foo(x)) =>`): what follows the groups that hold it.
  let depth = 0;
  let outer = -1;
  for (let i = close; i < after.length; i++) {
    const ch = after[i];
    if (ch === "(" || ch === "[" || ch === "{") depth++;
    else if (ch === ")" || ch === "]" || ch === "}") {
      depth--;
      if (depth < 0) {
        outer = i + 1;
        depth = 0;
      }
    }
  }
  // `|` after an enclosing group may be a bitwise or of a call's result: only an arrow or a guard counts there.
  return outer >= 0 && /^\s*(?:=>|if\s)/.test(after.slice(outer));
}

const rest = (generic: string): RegExp => new RegExp(`^\\s*(?:\\?\\.)?\\s*(?:${generic})?\\s*`);

/** The call-detection table, by language id (the language of the document's file). */
const CALL_RULES: Readonly<Record<string, CallRules>> = {
  typescript: { generic: rest(ANGLE), newKeyword: true },
  java: { generic: rest(ANGLE), newKeyword: true },
  csharp: { generic: rest(ANGLE), newKeyword: true },
  go: { generic: rest(SQUARE) },
  rust: { generic: rest(`::${ANGLE}`), macro: true, callConstructs: true, patterns: true },
  python: { generic: rest(SQUARE), decorator: true, callConstructs: true },
};
const DEFAULT_RULES: CallRules = CALL_RULES.typescript as CallRules;

/**
 * Reads the use off the text around the occurrence: the line it is on and, when nothing follows the name (and its
 * generic arguments) on that line, the first non-blank character of the next line. `lineIndex` is 0-based.
 */
export function useAt(
  lines: readonly string[],
  lineIndex: number,
  start: number,
  end: number,
  lang: string,
): Use {
  const rules = CALL_RULES[lang] ?? DEFAULT_RULES;
  const before = (lines[lineIndex] ?? "").slice(0, start);
  let after = (lines[lineIndex] ?? "").slice(end);
  let openers = "(";
  if (rules.macro && after.startsWith("!")) {
    after = after.slice(1);
    openers = "([{";
  }
  const tail = after.slice((rules.generic.exec(after) as RegExpExecArray)[0].length);
  let called: boolean;
  if (tail === "") {
    const next = (lines[lineIndex + 1] ?? "").trimStart();
    called = next !== "" && openers.includes(next[0] as string);
  } else {
    called = openers.includes(tail[0] as string);
  }
  // Only the last name of the decorator expression is applied: `@size.setter` does not call `size`.
  if (rules.decorator && /^\s*@(?:[\w$]+\.)*$/.test(before) && (after === "" || after.startsWith("(")))
    called = true;
  const newBefore = rules.newKeyword === true && /(?:^|[^\w$])new\s+$/.test(before);
  // A tuple-struct pattern names the type to take a value apart: a use of the type, no call.
  if (rules.patterns && called && tail !== "" && rustPattern(before, tail)) called = false;
  return {
    tag: /<\/?$/.test(before),
    called,
    constructed: newBefore || (rules.callConstructs === true && called),
  };
}

/**
 * The edge kind a reference makes, or undefined when it is none of them (a read of a value, a name passed along, an
 * import). `renders` is a non-type reference right after `<` or `</` in a `.tsx` or JavaScript document (JSX is allowed in `.js`; elsewhere `<Name` opens a type-argument list). A type target is `references_type`, except when it is
 * constructed (`new X`), which calls it. A call or construction (`calls`, `uses_hook` for a hook) needs a target that
 * is a function: the descriptor is a method (`name().`), or a term that maps to a function-like symbol. At a file level
 * (no enclosing symbol) a type reference makes no edge.
 */
function edgeKindOf(
  use: Use,
  suffix: ScipSuffix | undefined,
  target: SymbolKind,
  jsx: boolean,
): EdgeKind | undefined {
  if (use.tag && jsx && !TYPE_LIKE.has(target)) return "renders";
  if (TYPE_LIKE.has(target)) return use.constructed ? "calls" : "references_type";
  const isFunction =
    suffix === "method" || ((suffix === "term" || suffix === "macro") && FUNCTION_LIKE.has(target));
  if (isFunction && (use.called || use.constructed)) return target === "hook" ? "uses_hook" : "calls";
  // A function, method, component or hook that is passed along or read, not called (b10).
  if (isFunction) return "references";
  return undefined;
}

/** Starts an import or re-export statement of TypeScript/JavaScript (not a dynamic `import(`). */
const TS_IMPORT = /^\s*(?:import\b(?!\s*\()|export\s+(?:type\s+)?(?:\*|\{))/;
/** Ends one: the module string, or `require(`. */
const TS_IMPORT_DONE = /\bfrom\s*['"`]|^\s*import\s*['"`]|=\s*require\s*\(|;\s*$/;

/**
 * The 0-based lines that belong to an import statement, by language id: TypeScript/JavaScript `import` and
 * `export {...}` / `export * from` (an export list has its own `exports` edges), Java `import`, Python `import` and
 * `from ... import` (parenthesized or continued), Rust `use` (anywhere, nested in a function too), C# `using`
 * directives and Go `import`. A reference on them is no edge: the parser's `imports` edges stand for it, and the
 * indexers set the `Import` role unevenly.
 */
export function importLines(lines: readonly string[], lang: string): Set<number> {
  const out = new Set<number>();
  const until = (i: number, done: (line: string, j: number) => boolean): number => {
    const stop = Math.min(lines.length, i + 200);
    for (let j = i; j < stop; j++) {
      out.add(j);
      if (done(lines[j] ?? "", j)) return j;
    }
    return i;
  };
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i] ?? "";
    if (lang === "typescript") {
      if (!TS_IMPORT.test(l)) continue;
      let depth = 0;
      i = until(i, (line) => {
        for (const ch of line) depth += ch === "{" ? 1 : ch === "}" ? -1 : 0;
        return depth <= 0 && (TS_IMPORT_DONE.test(line) || /}\s*$/.test(line));
      });
    } else if (lang === "java") {
      if (/^\s*import\s/.test(l)) out.add(i);
    } else if (lang === "python") {
      if (!/^\s*(?:import\s|from\s+\S+\s+import\b)/.test(l)) continue;
      if (l.includes("(") && !l.includes(")")) i = until(i, (line, j) => j > i && line.includes(")"));
      else if (/\\\s*$/.test(l)) i = until(i, (line) => !/\\\s*$/.test(line));
      else out.add(i);
    } else if (lang === "rust") {
      if (/^\s*(?:pub(?:\([^)]*\))?\s+)?use\s/.test(l)) i = until(i, (line) => line.includes(";"));
    } else if (lang === "csharp") {
      if (/^\s*(?:global\s+)?using\s+(?:static\s+)?[\w.]+\s*(?:=\s*[^;(]+)?;/.test(l)) out.add(i);
    } else if (lang === "go") {
      if (/^\s*import\s*\(/.test(l)) i = until(i, (line, j) => j > i && /^\s*\)/.test(line));
      else if (/^\s*import\s/.test(l)) out.add(i);
    }
  }
  return out;
}

/** What starts a decorator line, by language id: Python and TypeScript decorators, Rust outer attributes. */
const DECORATOR: Readonly<Record<string, RegExp>> = { python: /^\s*@/, typescript: /^\s*@/, rust: /^\s*#\[/ };
/** Rust: the first line of a macro call that goes on below (`define_error! {`), as an item macro's call starts. */
const RUST_ITEM_MACRO = /^\s*[A-Za-z_][\w:]*!\s*[({]\s*$/;

/**
 * The symbol each decorator line belongs to, by 1-based line: a run of decorators (Python, TypeScript) or outer
 * attributes (Rust `#[...]`; a call of each may span lines) belongs to the definition right below it, whose parser
 * symbol starts at the definition, not at the first decorator. In Rust the run may also hold comment lines and the
 * first line of an item macro's call (`define_error! {` above `pub struct TooLong(Meters);`), as rust-analyzer's
 * range of the item holds them. One pass over the file.
 */
function decoratorOwners<S extends { startLine: number }>(
  symbols: readonly S[],
  lines: readonly string[],
  lang: string,
): Map<number, S> {
  const out = new Map<number, S>();
  const decorator = DECORATOR[lang];
  if (!decorator) return out;
  const rust = lang === "rust";
  const starts = new Map<number, S>();
  for (const sym of symbols) if (!starts.has(sym.startLine)) starts.set(sym.startLine, sym);
  let run: number[] = [];
  let depth = 0;
  for (let j = 0; j < lines.length; j++) {
    const t = lines[j] ?? "";
    if (depth === 0) {
      if (decorator.test(t)) run.push(j + 1);
      else if (rust && RUST_ITEM_MACRO.test(t)) {
        // Its delimiter is not counted: the call's body is the item that owns the run.
        run.push(j + 1);
        continue;
      } else if (rust && run.length > 0 && /^\s*\/\//.test(t)) {
        continue;
      } else {
        if (run.length > 0 && t.trim() !== "") {
          const owner = starts.get(j + 1);
          if (owner) for (const l of run) out.set(l, owner);
          run = [];
        }
        continue;
      }
    } else run.push(j + 1);
    for (const ch of t)
      depth += ch === "(" || ch === "[" || ch === "{" ? 1 : ch === ")" || ch === "]" || ch === "}" ? -1 : 0;
    if (depth < 0 || run.length > 200) {
      depth = 0;
      run = [];
    }
  }
  return out;
}

/** `Descriptor.Suffix` of the last descriptor of a symbol: namespace `/`, type `#`, term `.`, method `().`, meta `:`, macro `!`, type parameter `[x]`, parameter `(x)`. */
export type ScipSuffix =
  | "namespace"
  | "type"
  | "term"
  | "method"
  | "meta"
  | "macro"
  | "typeParameter"
  | "parameter";

/**
 * The text inside the `[...]` or `(...)` that opens at `s[start]`, and the index after its closing bracket. The text
 * may be wrapped in backticks, in which `]`, `)`, spaces and a doubled backtick (one backtick) are part of the name,
 * so the closing bracket is the first one after the closing backtick.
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

/**
 * The last descriptor of a SCIP symbol string (`<scheme> <manager> <package> <version> <descriptors>`): its name as the
 * code spells it (`formatRelativeDate` for a function, `increment` for the method `Counter#increment().`) and its
 * suffix. A local symbol (`local 3`) and a malformed string give undefined. Names are plain identifier characters or
 * wrapped in backticks, in which a doubled backtick is one.
 */
export function scipDescriptor(symbol: string): { name: string; suffix: ScipSuffix } | undefined {
  const all = scipDescriptors(symbol);
  return all?.[all.length - 1];
}

/** Every descriptor of a SCIP symbol string, in order (see `scipDescriptor`); undefined for a local or malformed one. */
function scipDescriptors(symbol: string): { name: string; suffix: ScipSuffix }[] | undefined {
  if (symbol.startsWith("local ")) return undefined;
  // Four space-separated fields, a double space inside a field standing for one space.
  let at = 0;
  for (let field = 0; field < 4; field++) {
    for (;;) {
      const i = symbol.indexOf(" ", at);
      if (i < 0) return undefined;
      if (symbol[i + 1] === " ") {
        at = i + 2;
        continue;
      }
      at = i + 1;
      break;
    }
  }
  const s = symbol.slice(at);
  const all: { name: string; suffix: ScipSuffix }[] = [];
  let i = 0;
  while (i < s.length) {
    let name = "";
    const c = s[i];
    if (c === "[" || c === "(") {
      const b = readBracketed(s, i);
      if (!b) return undefined;
      all.push({ name: b.name, suffix: c === "[" ? "typeParameter" : "parameter" });
      i = b.end;
      continue;
    }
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
    const c2 = s[i];
    let suffix: ScipSuffix;
    if (c2 === "(") {
      const b = readBracketed(s, i);
      if (!b || s[b.end] !== ".") return undefined;
      i = b.end + 1;
      suffix = "method";
    } else {
      const known: Record<string, ScipSuffix> = {
        "/": "namespace",
        "#": "type",
        ".": "term",
        ":": "meta",
        "!": "macro",
      };
      suffix = known[c2 ?? ""] as ScipSuffix;
      if (suffix === undefined) return undefined;
      i++;
    }
    all.push({ name, suffix });
  }
  return all.length > 0 ? all : undefined;
}

/**
 * The column scip-java 0.12.3 reports for the character offset `k` of a Java line that holds tabs (measured on
 * `fixtures/java-basic`, #210): javac counts a tab as the distance to the next multiple of 8, and scip-java takes 7 off
 * again for each tab of the unbroken run of tabs at the start of the line.
 */
function javaTabColumns(line: string, upTo: number): number {
  let col = 0;
  let leading = true;
  let discount = 0;
  for (let k = 0; k < upTo && k < line.length; k++) {
    if (line[k] === "\t") {
      col = col - (col % 8) + 8;
      if (leading) discount += 7;
    } else {
      col++;
      leading = false;
    }
  }
  return col - discount;
}

/** The character offset on `line` that scip-java reports as `column`, or undefined when no offset has that column. */
function javaTabOffset(line: string, column: number): number | undefined {
  for (let k = 0; k <= line.length; k++) {
    const c = javaTabColumns(line, k);
    if (c === column) return k;
    if (c > column) return undefined;
  }
  return undefined;
}

/**
 * Maps the columns of a Java document whose lines hold tabs back to character offsets (#210), in place. A document is
 * mapped only when its tab-line ranges spell their symbols' names more often as mapped than as reported, so an indexer
 * that reports plain character offsets (a newer scip-java) is left alone. Documents in UTF-8 or UTF-32 are not touched.
 */
function fixJavaTabColumns(doc: ScipDocument, lines: string[]): void {
  if (doc.positionEncoding === 1 || doc.positionEncoding === 3) return;
  const onTabLines = doc.occurrences.filter(
    (o) => o.line < lines.length && o.endLine === o.line && (lines[o.line] as string).includes("\t"),
  );
  if (onTabLines.length === 0) return;
  let mapped = 0;
  let plain = 0;
  for (const o of onTabLines) {
    if (o.symbol.startsWith("local ")) continue;
    const d = scipDescriptor(o.symbol);
    if (!d || (d.suffix !== "type" && d.suffix !== "term" && d.suffix !== "method")) continue;
    if (d.name.startsWith("<") || d.name.startsWith(".") || d.name === "default") continue;
    const line = lines[o.line] as string;
    if (line.slice(o.startCharacter, o.endCharacter) === d.name) plain++;
    const a = javaTabOffset(line, o.startCharacter);
    const b = javaTabOffset(line, o.endCharacter);
    if (a !== undefined && b !== undefined && line.slice(a, b) === d.name) mapped++;
  }
  if (mapped <= plain) return;
  for (const o of doc.occurrences) {
    const fix = (n: number, at: number): number => {
      const line = lines[at];
      if (line === undefined || !line.includes("\t")) return n;
      return javaTabOffset(line, n) ?? n;
    };
    o.startCharacter = fix(o.startCharacter, o.line);
    o.endCharacter = fix(o.endCharacter, o.endLine);
  }
}

/**
 * The line breaks an indexer counts besides `\n` and `\r\n`, by the language of the document: a lone `\r` for all but
 * Go (go/token) and Rust (rust-analyzer), which count `\n` alone; also U+2028 and U+2029 for TypeScript and JavaScript
 * (the TypeScript compiler), and U+0085 for C# (Roslyn). The graph counts `\n` alone (tree-sitter rows).
 */
function otherBreaks(lang: string): RegExp | undefined {
  if (lang === "go" || lang === "rust") return undefined;
  if (lang === "java" || lang === "python") return /\r(?!\n)/g;
  if (lang === "csharp") return /\r(?!\n)|[\u0085\u2028\u2029]/g;
  return /\r(?!\n)|[\u2028\u2029]/g;
}

/**
 * Moves the positions of a document whose indexer counts more line breaks than `\n` (see `otherBreaks`) onto the lines
 * of the file split at `\n`, so that a file with a lone `\r` or a U+2028 in a string keeps its later lines in step.
 */
function fixLineBreaks(doc: ScipDocument, source: string, lines: string[], lang: string): void {
  const extra = otherBreaks(lang);
  if (!extra || source.search(extra) < 0) return;
  const encoding = doc.positionEncoding;
  // Where each line starts in the source (UTF-16 offsets), as the indexer counts lines and as the graph does.
  const starts = (re: RegExp): number[] => [0, ...[...source.matchAll(re)].map((m) => m.index + m[0].length)];
  const theirs = starts(new RegExp(`\\r\\n|\\n|${extra.source}`, "g"));
  const ours = starts(/\n/g);
  const at = (line: number, character: number): [number, number] => {
    const start = theirs[line];
    if (start === undefined) return [line, character];
    const end = theirs[line + 1] ?? source.length;
    const offset = start + unitOffset(source.slice(start, end), character, encoding);
    let lo = 0;
    let hi = ours.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if ((ours[mid] as number) <= offset) lo = mid;
      else hi = mid - 1;
    }
    const before = (lines[lo] ?? "").slice(0, offset - (ours[lo] as number));
    const units =
      encoding === 1
        ? Buffer.byteLength(before, "utf8")
        : encoding === 3
          ? Array.from(before).length
          : before.length;
    return [lo, units];
  };
  for (const o of doc.occurrences) {
    [o.line, o.startCharacter] = at(o.line, o.startCharacter);
    [o.endLine, o.endCharacter] = at(o.endLine, o.endCharacter);
    if (o.enclosing) {
      const [a, b] = at(o.enclosing[0], o.enclosing[1]);
      const [c, d] = at(o.enclosing[2], o.enclosing[3]);
      o.enclosing = [a, b, c, d];
    }
  }
}

/** The UTF-16 offset in `line` of a character offset counted in the document's position encoding. */
function unitOffset(line: string, offset: number, encoding: PositionEncoding): number {
  if (encoding === 1) return Buffer.from(line, "utf8").subarray(0, offset).toString("utf8").length;
  if (encoding === 3) return Array.from(line).slice(0, offset).join("").length;
  return offset;
}

/** The text of `[start, end)` on one line, characters counted as the document's position encoding says. */
function sliceLine(line: string, start: number, end: number, encoding: PositionEncoding): string | undefined {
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
}

const unquote = (s: string): string =>
  s.length >= 2 && /^['"`]/.test(s) && s.endsWith(s[0] as string) ? s.slice(1, -1) : s;

/**
 * Whether a document is no longer the file that was indexed, and which of its definitions do not match the file. When
 * the document carries its text (most indexers do not) the hashes of the two texts are compared. Otherwise the index
 * holds no hash, so the file is stale when its content is not what CodePlumb recorded when it made the index
 * (`indexedHash`) or, with no record, when it was modified after the index file was written (`indexMtimeMs`), when a
 * range lies outside it, or when more than max(1, ceil(5%)) of the checked definitions of non-local symbols do not
 * spell the symbol's name at their range (a quoted name is compared without its quotes; `<...>` and `.ctor` names are
 * not checked). The mismatching definitions of a document that is not stale are returned, to be left unmapped.
 */
function isStale(
  doc: ScipDocument,
  file: ScipSourceFile,
  lines: string[],
  indexMtimeMs: number,
  ignoreMtime: boolean,
  indexedHash: string | undefined,
): { stale: boolean; mismatched: Set<ScipOccurrence> } {
  const mismatched = new Set<ScipOccurrence>();
  if (doc.text !== undefined) {
    const stale =
      createHash("sha256").update(Buffer.from(doc.text, "utf8")).digest("hex") !== file.contentHash;
    return { stale, mismatched };
  }
  // A branch switch and back touches files without changing them, so a known hash decides, not the time.
  if (indexedHash !== undefined) {
    if (indexedHash !== file.contentHash) return { stale: true, mismatched };
  } else if (!ignoreMtime && file.mtimeMs > indexMtimeMs) return { stale: true, mismatched };
  const encoding = doc.positionEncoding;
  let checked = 0;
  for (const o of doc.occurrences) {
    if (o.symbol.startsWith("local ")) continue;
    if (o.line < 0 || o.line >= lines.length || o.endLine >= lines.length) return { stale: true, mismatched };
    if (o.endLine !== o.line || o.startCharacter === o.endCharacter) continue;
    const text = sliceLine(lines[o.line] as string, o.startCharacter, o.endCharacter, encoding);
    if (text === undefined) return { stale: true, mismatched };
    if ((o.roles & SYMBOL_ROLE_DEFINITION) === 0) continue;
    // Only a declared name is checked: a meta descriptor (`posts0:`) is made up by the indexer.
    const d = scipDescriptor(o.symbol);
    if (!d || (d.suffix !== "type" && d.suffix !== "term" && d.suffix !== "method")) continue;
    if (d.name.startsWith("<") || d.name.startsWith(".") || d.name === "default") continue;
    checked++;
    if (unquote(text) !== unquote(d.name)) mismatched.add(o);
  }
  return { stale: mismatched.size > Math.max(1, Math.ceil(0.05 * checked)), mismatched };
}

/** Whether `<Name` can be a JSX tag in this document: `.tsx`, and the JavaScript files (`.js .jsx .mjs .cjs`), which parse as JSX. */
export function isJsxPath(path: string): boolean {
  const lang = dialectOf(path).lang;
  return lang === "tsx" || lang === "jsx";
}

/** The node kind of a definition by its SCIP `SymbolInformation.Kind` (descriptor suffix when 0), when it is S1. */
function madeKind(kind: number, suffix: ScipSuffix): SymbolKind | undefined {
  if (kind === 17 || kind === 25) return "function"; // Function, Macro
  if ([9, 26, 66, 70, 80].includes(kind)) return "method"; // Constructor, Method, AbstractMethod, TraitMethod, StaticMethod
  if (kind === 7 || kind === 49) return "class"; // Class, Struct
  if (kind === 11) return "enum";
  if (kind === 21 || kind === 53) return "interface"; // Interface, Trait
  if (kind === 54 || kind === 55) return "type"; // Type, TypeAlias
  if (kind !== 0) return undefined;
  return suffix === "method" || suffix === "macro" ? "function" : suffix === "type" ? "class" : undefined;
}

/**
 * Rust: the nodes the index gives a document's file for items a macro call makes and names by its arguments
 * (`unit_fn!(metre, "m");` with `macro_rules! unit_fn { ($name:ident, ...) => { pub fn $name() ... } }`): rust-analyzer
 * puts the definition at the argument, where the parser sees only a macro call. A definition of a function, method,
 * struct, enum, trait or type alias (by its SCIP kind) that matches no symbol of the file and lies in none gets a node:
 * named like the parser names Rust items (`Type.method` for a method whose descriptor names its type, `name!` for a
 * macro), id `sym:<repo>:<path>#<name>` (with `~2`, `~3` on a clash), over the lines of its `enclosing_range` (the macro
 * call), else of its name.
 */
function madeSymbols(doc: ScipDocument, file: ScipSourceFile): ScipMadeSymbol[] {
  const kinds = new Map(doc.symbols.map((s) => [s.symbol, s.kind]));
  const ids = new Set(file.symbols.map((s) => s.id));
  const seen = new Set<string>();
  const out: ScipMadeSymbol[] = [];
  for (const o of doc.occurrences) {
    if ((o.roles & SYMBOL_ROLE_DEFINITION) === 0 || o.symbol === "" || o.symbol.startsWith("local "))
      continue;
    if ((o.line === o.endLine && o.startCharacter === o.endCharacter) || seen.has(o.symbol)) continue;
    const descriptors = scipDescriptors(o.symbol);
    const d = descriptors?.[descriptors.length - 1];
    if (!d) continue;
    const kind = madeKind(kinds.get(o.symbol) ?? 0, d.suffix);
    const line = o.line + 1;
    if (
      !kind ||
      matchDefinition(file.symbols, line, d.name, d.suffix) ||
      innermost(file.symbols, line, () => true)
    )
      continue;
    seen.add(o.symbol);
    const owner = d.suffix === "method" ? descriptors?.[descriptors.length - 2] : undefined;
    const name =
      owner?.suffix === "type" ? `${owner.name}.${d.name}` : d.suffix === "macro" ? `${d.name}!` : d.name;
    const base = `sym:${file.id.replace(/^file:/, "")}#${name}`;
    let id = base;
    for (let n = 2; ids.has(id); n++) id = `${base}~${n}`;
    ids.add(id);
    const [startLine, endLine] = o.enclosing ? [o.enclosing[0] + 1, o.enclosing[2] + 1] : [line, line];
    out.push({
      id,
      name,
      kind: owner?.suffix === "type" && kind === "function" ? "method" : kind,
      startLine,
      endLine,
    });
  }
  return out;
}

/** A definition of a SCIP symbol in one document: its node, or the node that owns it (`member`). */
interface Definition {
  id: string;
  kind: SymbolKind;
  member: boolean;
  /** The symbol of the type a member's descriptor names (`Type#field.`), when it has one. */
  parent?: string;
  /** The path of the document that defines it. */
  path: string;
}

/** How many leading folders two repo paths share. */
function sharedFolders(a: string, b: string): number {
  const x = a.split("/").slice(0, -1);
  const y = b.split("/").slice(0, -1);
  let n = 0;
  while (n < x.length && n < y.length && x[n] === y[n]) n++;
  return n;
}

/**
 * The definition a reference in `path` resolves to: one with a node over one without, then the one that shares the
 * most folders with the reference, then the first read.
 */
function resolve(list: readonly Definition[] | undefined, path: string): Definition | undefined {
  if (!list || list.length <= 1) return list?.[0];
  const pool = list.some((d) => !d.member) ? list.filter((d) => !d.member) : list;
  let best = pool[0];
  let score = best ? sharedFolders(best.path, path) : -1;
  for (const d of pool.slice(1)) {
    const n = sharedFolders(d.path, path);
    if (n > score) {
      best = d;
      score = n;
    }
  }
  return best;
}

interface Pending {
  /** The enclosing symbol, or the file id when the reference is outside every symbol that holds code. */
  from: string;
  fileId: string;
  /** The line of the reference (1-based). */
  line: number;
  /** Index of the referenced symbol in the shared string table (a string per reference would cost too much on a large index). */
  sym: number;
  use: Use;
  /** The document is JSX-capable (`.tsx` and every JavaScript extension, since JSX is allowed in `.js`): the only places `<Name` is a JSX tag. */
  jsx: boolean;
  /** The reference is on an import statement (`importLines`): no edge, counted in `otherRefs`. */
  imported: boolean;
  /** The text at the range. */
  name: string;
}

/** The package field of a global SCIP symbol (`<scheme> <manager> <package> <version> <descriptors>`). */
const packageOf = (symbol: string): string => symbol.split(" ", 3)[2] ?? ".";

/** A line that binds a local to a module loaded at run time: such a local stands for an import. */
const LOADS_MODULE = /\b(?:require|import)\s*\(/;

/** The innermost of the symbols whose lines contain `line` (1-based) and that `accept` allows. */
function innermost<S extends { startLine: number; endLine: number }>(
  symbols: readonly S[],
  line: number,
  accept: (s: S) => boolean,
): S | undefined {
  let best: S | undefined;
  for (const s of symbols) {
    if (s.startLine > line || s.endLine < line || !accept(s)) continue;
    if (!best || s.endLine - s.startLine < best.endLine - best.startLine) best = s;
  }
  return best;
}

const lastSegment = (name: string): string => name.slice(name.lastIndexOf(".") + 1);

/**
 * The symbol of the type a term belongs to (`... Foo#bar.` gives `... Foo#`), or undefined when the descriptor before
 * the term is not a type. `name` is the term's descriptor name; it is written in backticks when it is no plain
 * identifier.
 */
function parentTypeSymbol(symbol: string, name: string): string | undefined {
  const raw = /^[A-Za-z0-9_+\-$]+$/.test(name) ? name : `\`${name.replaceAll("`", "``")}\``;
  if (!symbol.endsWith(`${raw}.`)) return undefined;
  const parent = symbol.slice(0, symbol.length - raw.length - 1);
  return parent.endsWith("#") ? parent : undefined;
}

const CLASS_LIKE: ReadonlySet<SymbolKind> = new Set(["class", "type", "interface", "enum"]);
const CONSTRUCTOR_NAMES: ReadonlySet<string> = new Set(["<constructor>", "<init>", ".ctor"]);
const STATIC_INIT_NAMES: ReadonlySet<string> = new Set(["<clinit>", ".cctor"]);

/**
 * The symbol of a file that a definition of descriptor name `name` on `line` (1-based) maps to, or undefined. Among the
 * symbols whose lines contain the line: (a) the innermost whose last name segment is `name`; for a constructor
 * (`<constructor>`, `<init>`, `.ctor`) (b) the innermost named `constructor` or spelled like its owner (`Foo.Foo`),
 * else the innermost class-like one; for a static initializer (`<clinit>`, `.cctor`) (c) the innermost class-like one;
 * for an accessor `<get>x` or `<set>x` (d) the innermost whose last segment is `x`. A definition with the descriptor
 * suffix `macro` (a Rust `macro_rules!`) is matched as the name `<name>!`, the name of its symbol.
 */
export function matchDefinition<
  S extends { name: string; kind: SymbolKind; startLine: number; endLine: number },
>(symbols: readonly S[], line: number, descriptorName: string, suffix?: ScipSuffix): S | undefined {
  const name = suffix === "macro" ? `${descriptorName}!` : descriptorName;
  const pick = (accept: (s: S) => boolean): S | undefined => innermost(symbols, line, accept);
  const exact = pick((s) => lastSegment(s.name) === name);
  if (exact) return exact;
  if (CONSTRUCTOR_NAMES.has(name)) {
    return (
      pick((s) => {
        const parts = s.name.split(".");
        const last = parts[parts.length - 1];
        return last === "constructor" || (parts.length > 1 && last === parts[parts.length - 2]);
      }) ?? pick((s) => CLASS_LIKE.has(s.kind))
    );
  }
  if (STATIC_INIT_NAMES.has(name)) return pick((s) => CLASS_LIKE.has(s.kind));
  const accessor = /^<(?:get|set)>(.+)$/.exec(name);
  if (accessor) return pick((s) => lastSegment(s.name) === accessor[1]);
  return undefined;
}

export interface MapScipOptions {
  ignoreMtime?: boolean;
  root?: string;
  /** The content hashes of the files an index was made from, when they are known (`scipHashesOf`). */
  hashesOf?: (indexFile: string) => Map<string, string> | undefined;
}

/**
 * Reads a SCIP index and maps it onto the files and symbols of the repo (spec section 11, precise mode); the one-file
 * form of `mapScipFiles`.
 */
export function mapScip(
  indexFile: string,
  lookup: (relativePath: string) => ScipSourceFile | undefined,
  opts: MapScipOptions = {},
): Promise<ScipResult> {
  return mapScipFiles([indexFile], lookup, opts);
}

/**
 * Reads SCIP indexes and maps them onto the files and symbols of the repo (spec section 11, precise mode). Two passes:
 *
 * - Pass 1 reads every file in list order, one document at a time. A document whose path (see `documentPath`) is not an
 *   indexed file is skipped; the first document of a path wins and a later one is ignored and counted in `overlap`.
 *   One that is stale (see `isStale`) is counted and ignored. A definition occurrence of a non-local symbol maps to the
 *   symbol of that file chosen by `matchDefinition` (the innermost one named like the descriptor, with rules for
 *   constructors, static initializers and accessors); one it leaves unmatched is a member of the innermost symbol that
 *   contains it (its owner), and with no owner it is `unmodeled`; the first definition of a symbol wins, in any index. A reference
 *   occurrence is kept with the innermost function, method, component, hook or const that contains it as its source, or
 *   the file when there is none. Occurrences with the `Import` role and of local symbols are not read.
 * - Pass 2, after the last document of the last file, resolves each pending reference against the one table of
 *   definitions: a reference whose symbol has a definition becomes an edge from its source to the definition's symbol
 *   when `edgeKindOf` gives it a kind (`high`, `source: "scip"`); a symbol's reference to itself makes none. A reference
 *   that is none of a call, construction, render or type reference is counted in `otherRefs`. A reference to a member is
 *   a `references_type` edge to its owner when the owner is a class, interface, type or enum (not at file level), and
 *   no edge, counted in `memberRefs`, otherwise. References to symbols with no definition in any index (packages that
 *   are not in the repo, the language's built-ins) are `external`; those to symbols defined in the repo with no node and
 *   no owner are `unmodeled`; `unmapped` is their sum.
 */
export async function mapScipFiles(
  indexFiles: readonly string[],
  lookup: (relativePath: string) => ScipSourceFile | undefined,
  opts: MapScipOptions = {},
): Promise<ScipResult> {
  const stats = emptyStats();
  /**
   * The definitions of each symbol, one per document. A SCIP symbol should name one definition, but two packages that
   * share a name and version (a copied `package.json`) give the same symbol to their copies of a file; a reference then
   * resolves to the nearest one (`resolve`).
   */
  const definitions = new Map<string, Definition[]>();
  /** Symbols defined in the repo that got no node and no owner: a reference to one is `unmodeled`, not `external`. */
  const unmodeledSymbols = new Set<string>();
  const symbolIndex = new Map<string, number>();
  const symbolNames: string[] = [];
  const pending: Pending[] = [];
  const covered = new Map<string, string>();
  const madeByFile = new Map<string, ScipMadeSymbol[]>();
  const seenPaths = new Set<string>();
  const sites = new Map<string, Map<string, boolean>>();
  /** The packages the indexes have definitions of: a reference into one of them that has no definition is unresolved. */
  const ownPackages = new Set<string>();
  const mark = (fileId: string, line: number, name: string, resolved: boolean): void => {
    let names = sites.get(fileId);
    if (!names) {
      names = new Map();
      sites.set(fileId, names);
    }
    const key = `${line} ${name}`;
    names.set(key, resolved && (names.get(key) ?? true));
  };

  for (const indexFile of indexFiles) {
    const indexMtimeMs = (await fs.promises.stat(indexFile)).mtimeMs;
    const hashes = opts.hashesOf?.(indexFile);
    let prefix: string | undefined;
    for await (const item of readScip(indexFile)) {
      if (item.kind === "metadata") {
        prefix = projectPrefix(item.metadata.projectRoot, opts.root);
        continue;
      }
      const doc = item.document;
      const path = prefix ? posix.join(prefix, doc.path) : doc.path;
      const file = lookup(path);
      if (!file) continue;
      if (seenPaths.has(path)) {
        stats.overlap++;
        continue;
      }
      seenPaths.add(path);
      stats.documents++;
      const lines = file.source.split(/\r?\n/);
      fixLineBreaks(doc, file.source, lines, langIdByExtension(path));
      if (langIdByExtension(path) === "java") fixJavaTabColumns(doc, lines);
      const check = isStale(doc, file, lines, indexMtimeMs, opts.ignoreMtime === true, hashes?.get(path));
      if (check.stale) {
        stats.stale++;
        continue;
      }
      covered.set(file.id, path);
      const lang = langIdByExtension(path);
      const imports = importLines(lines, lang);
      const made = lang === "rust" ? madeSymbols(doc, file) : [];
      if (made.length > 0) madeByFile.set(file.id, made);
      const own = made.length > 0 ? { ...file, symbols: [...file.symbols, ...made] } : file;
      const decorators = decoratorOwners(own.symbols, lines, lang);
      // The locals the file itself declares. A local with no declaration stands for an import that was not resolved.
      const locals = new Set<string>();
      for (const o of doc.occurrences) {
        if ((o.roles & SYMBOL_ROLE_DEFINITION) === 0 || !o.symbol.startsWith("local ")) continue;
        if (!imports.has(o.line) && !LOADS_MODULE.test(lines[o.line] ?? "")) locals.add(o.symbol);
      }
      for (const o of doc.occurrences) {
        if (check.mismatched.has(o)) {
          stats.unmodeled++;
          unmodeledSymbols.add(o.symbol);
          continue;
        }
        readOccurrence(
          o,
          own,
          path,
          lines,
          doc.positionEncoding,
          isJsxPath(path),
          lang,
          imports.has(o.line),
          decorators,
          locals,
        );
      }
    }
  }

  function readOccurrence(
    o: ScipOccurrence,
    file: ScipSourceFile,
    path: string,
    lines: string[],
    encoding: PositionEncoding,
    jsx: boolean,
    lang: string,
    imported = false,
    decorators?: Map<number, ScipSourceFile["symbols"][number]>,
    locals?: ReadonlySet<string>,
  ): void {
    if (o.symbol === "") return;
    if ((o.roles & SYMBOL_ROLE_IMPORT) !== 0) return;
    const line = o.line + 1;
    if (o.symbol.startsWith("local ")) {
      if ((o.roles & SYMBOL_ROLE_DEFINITION) !== 0 || imported || o.endLine !== o.line) return;
      const text = lines[o.line] ?? "";
      const name = text.slice(
        unitOffset(text, o.startCharacter, encoding),
        unitOffset(text, o.endCharacter, encoding),
      );
      mark(file.id, line, name, locals?.has(o.symbol) === true);
      return;
    }
    if ((o.roles & SYMBOL_ROLE_DEFINITION) !== 0) {
      ownPackages.add(packageOf(o.symbol));
      if (o.line === o.endLine && o.startCharacter === o.endCharacter) return; // the file's own module symbol
      const descriptor = scipDescriptor(o.symbol);
      const sym =
        descriptor === undefined
          ? undefined
          : matchDefinition(file.symbols, line, descriptor.name, descriptor.suffix);
      const list = definitions.get(o.symbol) ?? [];
      definitions.set(o.symbol, list);
      const here = list.findIndex((d) => d.path === path);
      if (sym) {
        // The first definition that has a node wins over an earlier one that had none (an overload signature before
        // the implementation, a declaration before the definition).
        const entry: Definition = { id: sym.id, kind: sym.kind, member: false, path };
        if (here < 0) list.push(entry);
        else if (list[here]?.member) list[here] = entry;
        unmodeledSymbols.delete(o.symbol);
        return;
      }
      // A definition with no node of its own (a field, an enum member, a nested function, a local class) belongs to the
      // innermost symbol that contains it. A term of a type (`Type#field.`) belongs to that type even when it is
      // defined inside a method (`self.x = ...` in `__init__`, `this.x = ...` in a constructor): pass 2 prefers it.
      const owner = innermost(file.symbols, line, () => true);
      const parent = descriptor?.suffix === "term" ? parentTypeSymbol(o.symbol, descriptor.name) : undefined;
      if (owner || parent) {
        if (here < 0)
          list.push({
            id: owner?.id ?? "",
            kind: owner?.kind ?? "const",
            member: true,
            ...(parent ? { parent } : {}),
            path,
          });
      } else {
        if (list.length === 0) definitions.delete(o.symbol);
        stats.unmodeled++;
        unmodeledSymbols.add(o.symbol);
      }
      return;
    }
    const from = decorators?.get(line) ?? innermost(file.symbols, line, (s) => SOURCE_KINDS.has(s.kind));
    // The text before and after the range, as UTF-16 code units: a document in another encoding is read through it.
    const text = lines[o.line] ?? "";
    const start = unitOffset(text, o.startCharacter, encoding);
    const end = o.endLine === o.line ? unitOffset(text, o.endCharacter, encoding) : text.length;
    // scip-python writes a redefinition (an `@overload` stub after the first, a property setter) as a reference at the
    // name of its `def`: it is a definition, no use.
    if (lang === "python" && /^\s*(?:async\s+)?(?:def|class)\s+$/.test(text.slice(0, start))) {
      stats.otherRefs++;
      return;
    }
    let sym = symbolIndex.get(o.symbol);
    if (sym === undefined) {
      sym = symbolNames.length;
      symbolNames.push(o.symbol);
      symbolIndex.set(o.symbol, sym);
    }
    pending.push({
      from: from?.id ?? file.id,
      fileId: file.id,
      line,
      sym,
      use: useAt(lines, o.line, start, end, lang),
      jsx,
      imported,
      name: text.slice(start, end),
    });
  }

  const byFile = new Map<string, Map<string, EdgeRecord>>();
  for (const id of covered.keys()) byFile.set(id, new Map());
  // A member defined inside a method belongs to the type its symbol names, when that type has a node.
  for (const [symbol, list] of definitions) {
    for (const d of [...list]) {
      if (!d.member || d.parent === undefined) continue;
      const t = resolve(definitions.get(d.parent), d.path);
      if (t && !t.member && TYPE_LIKE.has(t.kind)) {
        d.id = t.id;
        d.kind = t.kind;
      } else if (d.id === "") {
        // No node holds the definition and its type has none either: unmodeled, like any definition with no owner.
        list.splice(list.indexOf(d), 1);
        stats.unmodeled++;
      }
    }
    if (list.length === 0) {
      definitions.delete(symbol);
      unmodeledSymbols.add(symbol);
    }
  }
  for (const p of pending) {
    const symbol = symbolNames[p.sym] as string;
    const target = resolve(definitions.get(symbol), covered.get(p.fileId) ?? "");
    if (!p.imported) {
      const pkg = packageOf(symbol);
      const unresolved = !target && !unmodeledSymbols.has(symbol) && pkg !== "." && ownPackages.has(pkg);
      mark(p.fileId, p.line, p.name, !unresolved);
    }
    if (!target) {
      if (unmodeledSymbols.has(symbol)) stats.unmodeled++;
      else stats.external++;
      continue;
    }
    if (p.imported) {
      stats.otherRefs++;
      continue;
    }
    // A reference to a member is a reference to its owner when that is a type; a function's nested definition makes none.
    // A parameter or type parameter makes no edge whatever its owner is, so a method's use of `T` is not a use of its class.
    const suffix = scipDescriptor(symbol)?.suffix;
    const isParam = suffix === "parameter" || suffix === "typeParameter";
    if (target.member && (isParam || !TYPE_LIKE.has(target.kind))) {
      stats.memberRefs++;
      continue;
    }
    if (target.id === p.from) continue;
    let kind: EdgeKind | undefined;
    if (target.member) {
      kind = "references_type";
    } else {
      kind = edgeKindOf(p.use, scipDescriptor(symbol)?.suffix, target.kind, p.jsx);
    }
    if (!kind) {
      stats.otherRefs++;
      continue;
    }
    const edges = byFile.get(p.fileId) as Map<string, EdgeRecord>;
    const key = `${p.from}\0${target.id}\0${kind}`;
    let e = edges.get(key);
    if (!e) {
      e = {
        src: p.from,
        dst: target.id,
        kind,
        confidence: "high",
        count: 0,
        evidence: [],
        fileId: p.fileId,
        source: "scip",
      };
      edges.set(key, e);
    }
    e.count++;
    const ev = `${covered.get(p.fileId)}:${p.line}`;
    if (e.evidence.length < EVIDENCE_CAP && !e.evidence.includes(ev)) e.evidence.push(ev);
  }

  const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
  const out = new Map<string, EdgeRecord[]>();
  for (const [id, m] of byFile) {
    const list = [...m.values()].sort(
      (a, b) => cmp(a.src, b.src) || cmp(a.dst, b.dst) || cmp(a.kind, b.kind),
    );
    out.set(id, list);
    stats.edges += list.length;
  }
  stats.unmapped = stats.external + stats.unmodeled;
  return { edges: out, stats, sites, ...(madeByFile.size > 0 ? { symbols: madeByFile } : {}) };
}
