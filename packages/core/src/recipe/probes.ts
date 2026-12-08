import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { join, sep } from "node:path";
import { parse, type SgNode } from "@ast-grep/napi";
import type { AdapterResolver } from "../adapters/framework.js";
import { pathOfFileId } from "../ids.js";
import { grammarAvailable } from "../lang/engine/grammar.js";
import { langIdByExtension } from "../lang/langs.js";
import { goPack } from "../lang/packs/index.js";
import { isNode, type Node, nodeArray, unwrap, visit } from "../parse/ast.js";
import type { ParsedFile } from "../parse/index.js";
import type { AdapterNodeRecord, EdgeRecord, RecipeSiteRecord, WorkspaceRecord } from "../types.js";
import { looksLikeSql, scanSql } from "./helpers/sql-text.js";
import { MAX_TEXT_FILES } from "./schema.js";

/**
 * Recipe probes (spec section 9): six deterministic, per-file scans that record where a pattern MAY be (a call whose
 * first argument is a path, a decorator, an exported method-named function, SQL text, a verb call on an imported
 * receiver, a block-shaped schema file). A probe finds a candidate site and says nothing about what it is; the
 * recipe decides that. The vocabulary is protocol vocabulary only (HTTP method names, SQL statement shapes, generic
 * verbs): no framework, library or vendor name appears in this file.
 */

export type ProbeId =
  | "http-call"
  | "http-decorator"
  | "http-export"
  | "sql-text"
  | "access-call"
  | "schema-block";

export type ProbeLanguage = "typescript" | "go" | "text";

/** One candidate site of a file (one `recipe_sites` row). Lines are 1-based and inclusive. */
export interface RecipeSite extends RecipeSiteRecord {
  probe: ProbeId;
}

const HTTP_METHODS = ["get", "post", "put", "patch", "delete", "head", "options"];
const CALL_METHODS = new Set([
  ...HTTP_METHODS,
  "all",
  "any",
  "use",
  "route",
  "group",
  "handle",
  "handlefunc",
]);
const EXPORT_NAMES = new Set(HTTP_METHODS.map((m) => m.toUpperCase()));
const METHOD_PATH = /^(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+\//i;
const READ_VERBS = /^(?:find|get)|^(?:select|query|first|where)$/;
const WRITE_VERBS = /^(?:create|update|delete)|^(?:insert|upsert|remove|save|exec)$/;
const SQL_WORD = /\b(?:select|insert|update|delete|create|truncate)\b/i;
const MAX_STRING = 20000;
const MIN_BLOCKS = 3;
const SCHEMA_BLOCK = /^[ \t]*([A-Za-z_]\w*)[ \t]+([A-Za-z_]\w*)[ \t]*\{[ \t]*$/gm;
const CONTROL_WORDS = new Set([
  "if",
  "else",
  "for",
  "while",
  "switch",
  "function",
  "func",
  "do",
  "try",
  "catch",
]);

export const shapeKeyOf = (
  probe: ProbeId,
  language: ProbeLanguage,
  wsId: string,
  dependency: string,
  cls: string,
): string =>
  createHash("sha256")
    .update([probe, language, wsId, dependency || "local", cls].join("\0"))
    .digest("hex");

/** Offsets of line starts, for 1-based line lookups. */
class Lines {
  private readonly starts: number[] = [0];
  constructor(text: string) {
    for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) this.starts.push(i + 1);
  }
  lineOf(offset: number): number {
    let lo = 0;
    let hi = this.starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if ((this.starts[mid] as number) <= offset) lo = mid;
      else hi = mid - 1;
    }
    return lo + 1;
  }
}

export interface ProbeFileInput {
  fileId: string;
  path: string;
  source: string;
  ws: WorkspaceRecord;
  parsed: ParsedFile | undefined;
  /** Parsed form of another file (one hop of a local import to a declared dependency). */
  parsedOf?(fileId: string): ParsedFile | undefined;
  resolver: AdapterResolver;
  /** The file's top-level statements (oxc ESTree) for a TypeScript file. */
  program: Node[] | null;
}

const isBare = (spec: string): boolean => !spec.startsWith(".") && !spec.startsWith("/");

function declaredDependency(spec: string, deps: readonly string[]): string | null {
  if (!isBare(spec)) return null;
  for (const d of deps) if (spec === d || spec.startsWith(`${d}/`)) return d;
  return null;
}

/** The declared dependency a name of the file comes from: imported from it, or from a local file that imports it. */
function dependencyOfName(input: ProbeFileInput, name: string): string {
  const imp = input.parsed?.imports.find((i) => i.local === name && i.local !== "");
  if (!imp) return "local";
  const direct = declaredDependency(imp.specifier, input.ws.deps);
  if (direct) return direct;
  if (isBare(imp.specifier)) return "local";
  try {
    const t = input.resolver.resolveSpecifier(input.fileId, imp.specifier);
    if (t.kind !== "file") return "local";
    for (const i of input.parsedOf?.(t.fileId)?.imports ?? []) {
      const d = declaredDependency(i.specifier, input.ws.deps);
      if (d) return d;
    }
  } catch {
    // an unresolvable specifier is a local name
  }
  return "local";
}

/** Whether the import behind a name reaches a declared dependency (directly or through one local file). */
const reachesDependency = (input: ProbeFileInput, name: string): boolean =>
  dependencyOfName(input, name) !== "local";

function verbClass(method: string): "read" | "write" | null {
  const name = method.toLowerCase();
  if (WRITE_VERBS.test(name)) return "write";
  if (READ_VERBS.test(name)) return "read";
  return null;
}

function sqlClass(text: string): string | null {
  if (text.length < 12 || text.length > MAX_STRING || !SQL_WORD.test(text) || !looksLikeSql(text))
    return null;
  const kinds = new Set(scanSql(text).map((r) => (r.kind === "create" ? "table" : r.kind)));
  return kinds.size === 0 ? null : [...kinds].sort().join("+");
}

interface Collector {
  sites: RecipeSite[];
  add(
    probe: ProbeId,
    language: ProbeLanguage,
    dependency: string,
    cls: string,
    start: number,
    end: number,
  ): void;
  done(): RecipeSite[];
}

function collector(fileId: string, wsId: string): Collector {
  const sites: RecipeSite[] = [];
  return {
    sites,
    add(probe, language, dependency, cls, startLine, endLine) {
      sites.push({
        fileId,
        probe,
        shapeKey: shapeKeyOf(probe, language, wsId, dependency, cls),
        dependency,
        startLine,
        endLine: Math.max(startLine, endLine),
      });
    },
    // One site per (probe, start line): the table key. The first in source order wins.
    done() {
      const seen = new Set<string>();
      const out: RecipeSite[] = [];
      for (const s of sites.sort(
        (a, b) => a.startLine - b.startLine || (a.probe < b.probe ? -1 : a.probe > b.probe ? 1 : 0),
      )) {
        const k = `${s.probe}\0${s.startLine}`;
        if (seen.has(k)) continue;
        seen.add(k);
        out.push(s);
      }
      return out;
    },
  };
}

// ---------------------------------------------------------------------------------------------------------
// TypeScript

function stringOf(n: unknown): string | null {
  const v = unwrap(n);
  if (!isNode(v)) return null;
  if (v.type === "Literal" && typeof v.value === "string") return v.value;
  if (v.type === "TemplateLiteral") {
    const parts = nodeArray(v.quasis).map((q) => (q.value as { cooked?: string | null } | undefined)?.cooked);
    if (parts.some((p) => typeof p !== "string")) return null;
    return (parts as string[]).join("\u0001");
  }
  return null;
}

const isPathArg = (s: string | null): boolean => s !== null && (s.startsWith("/") || METHOD_PATH.test(s));

/** The identifier a member or call chain starts on (`a` in `a.b(c).d()`), or null. */
function chainRoot(expr: unknown): string | null {
  let cur = unwrap(expr);
  for (let i = 0; i < 64 && isNode(cur); i++) {
    if (cur.type === "Identifier") return cur.name as string;
    if (cur.type === "MemberExpression") cur = unwrap(cur.object);
    else if (cur.type === "CallExpression") cur = unwrap(cur.callee);
    else if (cur.type === "AwaitExpression") cur = unwrap(cur.argument);
    else return null;
  }
  return null;
}

function decoratorName(d: Node): string | null {
  let e = unwrap(d.expression);
  if (isNode(e) && e.type === "CallExpression") e = unwrap(e.callee);
  if (!isNode(e)) return null;
  if (e.type === "Identifier") return e.name as string;
  if (e.type === "MemberExpression" && isNode(e.property) && e.property.type === "Identifier")
    return e.property.name as string;
  return null;
}

function probeTypeScript(input: ProbeFileInput, out: Collector): void {
  const lines = new Lines(input.source);
  const span = (n: { start: number; end: number }): [number, number] => [
    lines.lineOf(n.start),
    lines.lineOf(Math.max(n.start, n.end - 1)),
  ];
  const program = input.program ?? [];

  // http-export: a top-level export named like an HTTP method.
  for (const st of program) {
    if (st.type !== "ExportNamedDeclaration") continue;
    const decl = unwrap(st.declaration);
    const names: string[] = [];
    if (isNode(decl)) {
      if (decl.type === "FunctionDeclaration" && isNode(decl.id)) names.push(decl.id.name as string);
      if (decl.type === "VariableDeclaration")
        for (const d of nodeArray(decl.declarations))
          if (isNode(d.id) && d.id.type === "Identifier") names.push(d.id.name as string);
    }
    for (const sp of nodeArray(st.specifiers)) {
      const ex = sp.exported;
      if (isNode(ex)) names.push(String(ex.name ?? ex.value ?? ""));
    }
    for (const name of names) {
      if (!EXPORT_NAMES.has(name)) continue;
      const [a, b] = span(st);
      out.add("http-export", "typescript", "local", name.toLowerCase(), a, b);
    }
  }

  visit(program, (n) => {
    if (n.type === "CallExpression") {
      const callee = unwrap(n.callee);
      const args = Array.isArray(n.arguments) ? (n.arguments as unknown[]) : [];
      if (isNode(callee) && callee.type === "MemberExpression" && callee.computed !== true) {
        const prop = callee.property;
        if (isNode(prop) && prop.type === "Identifier") {
          const method = prop.name as string;
          const lower = method.toLowerCase();
          const [a, b] = [lines.lineOf(prop.start), lines.lineOf(Math.max(n.start, n.end - 1))];
          const root = chainRoot(callee.object);
          const dependency = root ? dependencyOfName(input, root) : "local";
          if (CALL_METHODS.has(lower) && args.length >= 2 && isPathArg(stringOf(args[0])))
            out.add("http-call", "typescript", dependency, lower, a, b);
          const cls = verbClass(method);
          if (cls && root && reachesDependency(input, root))
            out.add("access-call", "typescript", dependency, cls, a, b);
        }
      }
    } else if (n.type === "Decorator") {
      const name = decoratorName(n)?.toLowerCase() ?? null;
      const call = unwrap(n.expression);
      const first =
        isNode(call) && call.type === "CallExpression" ? (call.arguments as unknown[])[0] : undefined;
      const viaName = name !== null && HTTP_METHODS.includes(name);
      if (
        viaName ||
        isPathArg(stringOf(first)) ||
        (first !== undefined && stringOf(first)?.startsWith("/"))
      ) {
        const [a, b] = span(n);
        out.add("http-decorator", "typescript", "local", viaName ? (name as string) : "path", a, b);
      }
    } else if (n.type === "Literal" || n.type === "TemplateLiteral") {
      const text = stringOf(n);
      const cls = text === null ? null : sqlClass(text);
      if (cls) {
        const [a, b] = span(n);
        out.add("sql-text", "typescript", "local", cls, a, b);
      }
    }
    return undefined;
  });
}

// ---------------------------------------------------------------------------------------------------------
// Go

const goStringKinds = ["interpreted_string_literal", "raw_string_literal"];

const goUnquote = (t: string): string => (t.length >= 2 ? t.slice(1, -1) : t);

function goRoot(source: string): SgNode | null {
  try {
    return grammarAvailable(goPack) ? parse("go" as never, source).root() : null;
  } catch {
    return null;
  }
}

function goChainRoot(n: SgNode | null): string | null {
  let cur = n;
  for (let i = 0; i < 64 && cur; i++) {
    const k = String(cur.kind());
    if (k === "identifier") return cur.text();
    if (k === "selector_expression") cur = cur.field("operand");
    else if (k === "call_expression") cur = cur.field("function");
    else return null;
  }
  return null;
}

function probeGo(input: ProbeFileInput, out: Collector): void {
  const root = goRoot(input.source);
  if (!root) return;
  const lineOf = (n: SgNode): [number, number] => [n.range().start.line + 1, n.range().end.line + 1];
  for (const call of root.findAll({ rule: { kind: "call_expression" } })) {
    const fn = call.field("function");
    if (!fn || String(fn.kind()) !== "selector_expression") continue;
    const field = fn.field("field");
    if (!field) continue;
    const method = field.text();
    const lower = method.toLowerCase();
    const args =
      call
        .field("arguments")
        ?.children()
        .filter((c) => c.isNamed()) ?? [];
    const rootName = goChainRoot(fn.field("operand"));
    const dependency = rootName ? dependencyOfName(input, rootName) : "local";
    const a = field.range().start.line + 1;
    const b = call.range().end.line + 1;
    const first = args[0];
    const firstText = first && goStringKinds.includes(String(first.kind())) ? goUnquote(first.text()) : null;
    if (CALL_METHODS.has(lower) && args.length >= 2 && isPathArg(firstText))
      out.add("http-call", "go", dependency, lower, a, b);
    const cls = verbClass(method);
    if (cls && rootName && reachesDependency(input, rootName))
      out.add("access-call", "go", dependency, cls, a, b);
  }
  for (const s of root.findAll({ rule: { any: goStringKinds.map((kind) => ({ kind })) } })) {
    const cls = sqlClass(goUnquote(s.text()));
    if (cls) {
      const [a, b] = lineOf(s);
      out.add("sql-text", "go", "local", cls, a, b);
    }
  }
}

// ---------------------------------------------------------------------------------------------------------
// Entry points

const isTestFile = (path: string): boolean =>
  /(?:^|\/)(?:__tests__|tests?)\//.test(path) ||
  /\.(?:test|spec)\.[a-z]+$/.test(path) ||
  path.endsWith("_test.go");

/** The sites of one TypeScript or Go file, sorted by line. Test files and other languages have none. */
export function probeSourceFile(input: ProbeFileInput): RecipeSite[] {
  if (isTestFile(input.path)) return [];
  const lang = input.path.endsWith(".go") ? "go" : langIdByExtension(input.path);
  if (lang !== "go" && lang !== "typescript") return [];
  const out = collector(input.fileId, input.ws.id);
  if (lang === "go") probeGo(input, out);
  else probeTypeScript(input, out);
  return out.done();
}

/** `.sql` text and block-shaped schema text of one non-source file. */
export function probeTextFile(fileId: string, wsId: string, path: string, text: string): RecipeSite[] {
  const out = collector(fileId, wsId);
  const lines = new Lines(text);
  const total = lines.lineOf(text.length);
  const sqlCls = path.endsWith(".sql") || SQL_WORD.test(text) ? sqlClass(text) : null;
  if (sqlCls) out.add("sql-text", "text", "local", sqlCls, 1, total);
  const blocks: number[] = [];
  for (const m of text.matchAll(SCHEMA_BLOCK)) {
    if (CONTROL_WORDS.has((m[1] as string).toLowerCase())) continue;
    blocks.push(lines.lineOf(m.index ?? 0));
  }
  if (blocks.length >= MIN_BLOCKS) {
    out.add(
      "schema-block",
      "text",
      "local",
      "block",
      blocks[0] as number,
      blocks[blocks.length - 1] as number,
    );
  }
  return out.done();
}

const SKIP_EXT =
  /\.(?:png|jpe?g|gif|webp|ico|svg|pdf|zip|gz|tgz|woff2?|ttf|eot|mp[34]|wasm|lock|lockb|map|min\.js|json|md|css|scss|less|snap|log|csv|tsv|txt)$/i;

/**
 * Tracked and untracked-but-not-ignored text files that are not source files, in path order, under the text-rule file
 * cap. Symbolic links and paths that resolve outside the repo are never read.
 */
export function listProbeTextFiles(
  root: string,
  isSource: (path: string) => boolean,
): { path: string; text: string }[] {
  let listed: string[];
  try {
    listed = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
      cwd: root,
      encoding: "utf8",
      maxBuffer: 1 << 28,
      stdio: ["ignore", "pipe", "ignore"],
    })
      .split("\0")
      .filter(Boolean);
  } catch {
    return [];
  }
  let realRoot: string;
  try {
    realRoot = realpathSync(root);
  } catch {
    return [];
  }
  const out: { path: string; text: string }[] = [];
  for (const p of [...new Set(listed)].sort()) {
    if (out.length >= MAX_TEXT_FILES) break;
    if (isSource(p) || SKIP_EXT.test(p)) continue;
    try {
      const abs = join(root, p);
      const st = lstatSync(abs);
      if (st.isSymbolicLink() || !st.isFile() || st.size > 1 << 20) continue;
      if (!realpathSync(abs).startsWith(realRoot + sep)) continue;
      const text = readFileSync(abs, "utf8");
      if (text.includes("\0")) continue;
      out.push({ path: p, text });
    } catch {
      // gone since it was listed
    }
  }
  return out;
}

/**
 * A site is COVERED when an adapter node of its file (its `data.line`, or the first line of its `data.handlerSpan`),
 * or the `path:line` evidence of a `reads` or `writes` edge, falls inside its line range.
 */
export function coveredSites(
  sites: readonly RecipeSite[],
  nodes: readonly AdapterNodeRecord[],
  edges: readonly EdgeRecord[],
): Set<RecipeSite> {
  const covered = new Set<RecipeSite>();
  for (const s of sites) {
    const path = pathOfFileId(s.fileId);
    const inside = (line: unknown): boolean =>
      typeof line === "number" && line >= s.startLine && line <= s.endLine;
    const hit =
      nodes.some((n) => n.fileId === s.fileId && inside(n.data.line)) ||
      edges.some(
        (e) =>
          (e.kind === "reads" || e.kind === "writes") &&
          e.evidence.some((ev) => {
            const i = ev.lastIndexOf(":");
            return i > 0 && ev.slice(0, i) === path && inside(Number(ev.slice(i + 1)));
          }),
      );
    if (hit) covered.add(s);
  }
  return covered;
}
