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
}

export interface ScipResult {
  /** For every file the index covers (a document that is not stale), the edges written from it, sorted. */
  edges: Map<string, EdgeRecord[]>;
  stats: ScipStats;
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
  };
}

/**
 * Merges the results of several indexes read in list order. For a file already covered by an earlier index the later
 * index's edges are ignored and counted in `overlap` (and not in `edges`); the other stats are summed.
 */
export function mergeScipResults(results: readonly ScipResult[]): ScipResult {
  const edges = new Map<string, EdgeRecord[]>();
  const stats = emptyStats();
  for (const r of results) {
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
  return { edges, stats };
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

/** The edges of a file the index covers: its inferred edges without those of `SCIP_EDGE_KINDS`, plus the edges from the index. */
export function withScipEdges(inferred: EdgeRecord[], scip: EdgeRecord[]): EdgeRecord[] {
  const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
  return [...inferred.filter((e) => !SCIP_EDGE_KINDS.includes(e.kind)), ...scip].sort(
    (a, b) => cmp(a.src, b.src) || cmp(a.dst, b.dst) || cmp(a.kind, b.kind),
  );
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

/** The symbols whose lines hold code that runs: a reference inside one of them belongs to it. */
const CODE_BEARING: ReadonlySet<SymbolKind> = new Set(["function", "method", "component", "hook", "const"]);

const TYPE_LIKE: ReadonlySet<SymbolKind> = new Set(["class", "interface", "type", "enum"]);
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
}

const rest = (generic: string): RegExp => new RegExp(`^\\s*(?:\\?\\.)?\\s*(?:${generic})?\\s*`);

/** The call-detection table, by language id (the language of the document's file). */
const CALL_RULES: Readonly<Record<string, CallRules>> = {
  typescript: { generic: rest(ANGLE), newKeyword: true },
  java: { generic: rest(ANGLE), newKeyword: true },
  csharp: { generic: rest(ANGLE), newKeyword: true },
  go: { generic: rest(SQUARE) },
  rust: { generic: rest(`::${ANGLE}`), macro: true },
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
  fileLevel: boolean,
  jsx: boolean,
): EdgeKind | undefined {
  if (use.tag && jsx && !TYPE_LIKE.has(target)) return "renders";
  if (TYPE_LIKE.has(target)) {
    if (use.constructed) return "calls";
    return fileLevel ? undefined : "references_type";
  }
  const isFunction =
    suffix === "method" || ((suffix === "term" || suffix === "macro") && FUNCTION_LIKE.has(target));
  if (isFunction && (use.called || use.constructed)) return target === "hook" ? "uses_hook" : "calls";
  // A function, method, component or hook that is passed along or read, not called (b10).
  if (isFunction) return fileLevel ? undefined : "references";
  return undefined;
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
  let last: { name: string; suffix: ScipSuffix } | undefined;
  let i = 0;
  while (i < s.length) {
    let name = "";
    const c = s[i];
    if (c === "[" || c === "(") {
      const b = readBracketed(s, i);
      if (!b) return undefined;
      last = { name: b.name, suffix: c === "[" ? "typeParameter" : "parameter" };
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
    last = { name, suffix };
  }
  return last;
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
 * holds no hash, so the file is stale when it was modified after the index file was written (`indexMtimeMs`), when a
 * range lies outside it, or when more than max(1, ceil(5%)) of the checked definitions of non-local symbols do not
 * spell the symbol's name at their range (a quoted name is compared without its quotes; `<...>` and `.ctor` names are
 * not checked). The mismatching definitions of a document that is not stale are returned, to be left unmapped.
 */
function isStale(
  doc: ScipDocument,
  file: ScipSourceFile,
  lines: string[],
  indexMtimeMs: number,
  ignoreMtime = false,
): { stale: boolean; mismatched: Set<ScipOccurrence> } {
  const mismatched = new Set<ScipOccurrence>();
  if (doc.text !== undefined) {
    const stale =
      createHash("sha256").update(Buffer.from(doc.text, "utf8")).digest("hex") !== file.contentHash;
    return { stale, mismatched };
  }
  if (!ignoreMtime && file.mtimeMs > indexMtimeMs) return { stale: true, mismatched };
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

interface Pending {
  /** The enclosing symbol, or the file id when the reference is outside every symbol that holds code. */
  from: string;
  fileLevel: boolean;
  fileId: string;
  /** The line of the reference (1-based). */
  line: number;
  /** Index of the referenced symbol in the shared string table (a string per reference would cost too much on a large index). */
  sym: number;
  use: Use;
  /** The document is JSX-capable (`.tsx` and every JavaScript extension, since JSX is allowed in `.js`): the only places `<Name` is a JSX tag. */
  jsx: boolean;
}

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

/**
 * Reads a SCIP index and maps it onto the files and symbols of the repo (spec section 11, precise mode); the one-file
 * form of `mapScipFiles`.
 */
export function mapScip(
  indexFile: string,
  lookup: (relativePath: string) => ScipSourceFile | undefined,
  opts: { ignoreMtime?: boolean; root?: string } = {},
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
  opts: { ignoreMtime?: boolean; root?: string } = {},
): Promise<ScipResult> {
  const stats = emptyStats();
  const definitions = new Map<string, { id: string; kind: SymbolKind; member: boolean }>();
  /** Symbols defined in the repo that got no node and no owner: a reference to one is `unmodeled`, not `external`. */
  const unmodeledSymbols = new Set<string>();
  const symbolIndex = new Map<string, number>();
  const symbolNames: string[] = [];
  const pending: Pending[] = [];
  const covered = new Map<string, string>();
  const seenPaths = new Set<string>();

  for (const indexFile of indexFiles) {
    const indexMtimeMs = (await fs.promises.stat(indexFile)).mtimeMs;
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
      if (langIdByExtension(path) === "java") fixJavaTabColumns(doc, lines);
      const check = isStale(doc, file, lines, indexMtimeMs, opts.ignoreMtime === true);
      if (check.stale) {
        stats.stale++;
        continue;
      }
      covered.set(file.id, path);
      for (const o of doc.occurrences) {
        if (check.mismatched.has(o)) {
          stats.unmodeled++;
          unmodeledSymbols.add(o.symbol);
          continue;
        }
        readOccurrence(o, file, lines, doc.positionEncoding, isJsxPath(path), langIdByExtension(path));
      }
    }
  }

  function readOccurrence(
    o: ScipOccurrence,
    file: ScipSourceFile,
    lines: string[],
    encoding: PositionEncoding,
    jsx: boolean,
    lang: string,
  ): void {
    if (o.symbol === "" || o.symbol.startsWith("local ")) return;
    if ((o.roles & SYMBOL_ROLE_IMPORT) !== 0) return;
    const line = o.line + 1;
    if ((o.roles & SYMBOL_ROLE_DEFINITION) !== 0) {
      if (o.line === o.endLine && o.startCharacter === o.endCharacter) return; // the file's own module symbol
      const descriptor = scipDescriptor(o.symbol);
      const sym =
        descriptor === undefined
          ? undefined
          : matchDefinition(file.symbols, line, descriptor.name, descriptor.suffix);
      if (sym) {
        if (!definitions.has(o.symbol))
          definitions.set(o.symbol, { id: sym.id, kind: sym.kind, member: false });
        return;
      }
      // A definition with no node of its own (a field, an enum member, a nested function, a local class) belongs to the
      // innermost symbol that contains it.
      const owner = innermost(file.symbols, line, () => true);
      if (owner) {
        if (!definitions.has(o.symbol))
          definitions.set(o.symbol, { id: owner.id, kind: owner.kind, member: true });
      } else {
        stats.unmodeled++;
        unmodeledSymbols.add(o.symbol);
      }
      return;
    }
    const from = innermost(file.symbols, line, (s) => CODE_BEARING.has(s.kind));
    // The text before and after the range, as UTF-16 code units: a document in another encoding is read through it.
    const text = lines[o.line] ?? "";
    const start = unitOffset(text, o.startCharacter, encoding);
    const end = o.endLine === o.line ? unitOffset(text, o.endCharacter, encoding) : text.length;
    let sym = symbolIndex.get(o.symbol);
    if (sym === undefined) {
      sym = symbolNames.length;
      symbolNames.push(o.symbol);
      symbolIndex.set(o.symbol, sym);
    }
    pending.push({
      from: from?.id ?? file.id,
      fileLevel: from === undefined,
      fileId: file.id,
      line,
      sym,
      use: useAt(lines, o.line, start, end, lang),
      jsx,
    });
  }

  const byFile = new Map<string, Map<string, EdgeRecord>>();
  for (const id of covered.keys()) byFile.set(id, new Map());
  for (const p of pending) {
    const symbol = symbolNames[p.sym] as string;
    const target = definitions.get(symbol);
    if (!target) {
      if (unmodeledSymbols.has(symbol)) stats.unmodeled++;
      else stats.external++;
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
      kind = p.fileLevel ? undefined : "references_type";
    } else {
      kind = edgeKindOf(p.use, scipDescriptor(symbol)?.suffix, target.kind, p.fileLevel, p.jsx);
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
  return { edges: out, stats };
}
