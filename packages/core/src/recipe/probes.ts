import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { join, sep } from "node:path";
import { parse, type SgNode } from "@ast-grep/napi";
import type { AdapterResolver } from "../adapters/framework.js";
import { parseId, pathOfFileId } from "../ids.js";
import { grammarAvailable } from "../lang/engine/grammar.js";
import { langIdByExtension } from "../lang/langs.js";
import { goPack } from "../lang/packs/index.js";
import { isNode, type Node, nodeArray, unwrap, visit } from "../parse/ast.js";
import type { ParsedFile } from "../parse/index.js";
import type { AdapterNodeRecord, EdgeRecord, RecipeSiteRecord, WorkspaceRecord } from "../types.js";
import { looksLikeSql, scanSql } from "./helpers/sql-text.js";
import { MAX_TEXT_FILES } from "./schema.js";

/**
 * Recipe probes (spec section 9): seven deterministic, per-file scans that record where a pattern MAY be (a call whose
 * first argument is a path, a decorator, an exported method-named function, SQL text, a verb call on an imported
 * receiver, a block-shaped schema file). A probe finds a candidate site and says nothing about what it is; the
 * recipe decides that. The vocabulary is protocol vocabulary only (HTTP method names, SQL statement shapes, generic
 * verbs): no framework, library or vendor name appears in this file.
 */

export type ProbeId =
  | "http-call"
  | "http-request"
  | "http-decorator"
  | "http-export"
  | "sql-text"
  | "access-call"
  | "schema-block"
  | "schema-decl";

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
/** A file lists at most this many `http-request` sites: a file of generated or hostile calls stays cheap. */
export const MAX_REQUEST_SITES_PER_FILE = 50;
const REQUEST_METHODS = new Set(["get", "post", "put", "patch", "delete", "head"]);
/** A string that names a request target: a path or an absolute http(s) URL. */
const REQUEST_TARGET = /^(?:\/|https?:\/\/)/;
const MIN_BLOCKS = 2;
const SCHEMA_BLOCK = /^[ \t]*([A-Za-z_]\w*)[ \t]+([A-Za-z_]\w*)[ \t]*\{[ \t]*$/gm;
const SCHEMA_DECL_NAMES = new Set(["table", "collection", "model", "schema", "entity"]);
const SCHEMA_DECL_CALL = /^(?:define|create)?(?:table|collection|model|schema|entity)$/i;
const SCHEMA_DECL_SUFFIX = /(?:Table|Collection|Model|Entity)$/;
const ROUTE_DEF_CALL = /^(?:create|define|register|add)?(?:route|endpoint)$/i;
const GO_SCHEMA_CALL = /^(?:table|collection|model)$/i;
const GO_PATH_BUILDERS = new Set(["path", "pathprefix", "group"]);
const GO_DB_TAG = /\b(?:db|sql|column):"/;
const isSchemaDeclCall = (name: string): boolean =>
  SCHEMA_DECL_CALL.test(name) || SCHEMA_DECL_SUFFIX.test(name);
const isRouteObjectArg = (arg: unknown): boolean => {
  const obj = unwrap(arg);
  if (!isNode(obj) || obj.type !== "ObjectExpression") return false;
  for (const prop of nodeArray(obj.properties)) {
    if (prop.type !== "Property" || prop.computed === true) continue;
    const key = prop.key;
    const keyName =
      isNode(key) && key.type === "Identifier"
        ? (key.name as string)
        : isNode(key) && key.type === "Literal" && typeof key.value === "string"
          ? key.value
          : null;
    if ((keyName === "path" || keyName === "url") && isPathArg(stringOf(prop.value))) return true;
  }
  return false;
};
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

/** A string literal, or a template without parts, as text. */
function plainText(n: unknown): string | null {
  const v = unwrap(n);
  if (!isNode(v)) return null;
  if (v.type === "Literal" && typeof v.value === "string") return v.value;
  if (v.type === "TemplateLiteral" && nodeArray(v.expressions).length === 0) {
    const q = nodeArray(v.quasis)[0]?.value as { cooked?: string | null } | undefined;
    return typeof q?.cooked === "string" ? q.cooked : null;
  }
  return null;
}

const isTextNode = (n: unknown): boolean => {
  const v = unwrap(n);
  return isNode(v) && (v.type === "TemplateLiteral" || (v.type === "Literal" && typeof v.value === "string"));
};

/**
 * A URL built from a value of unknown text and a literal that starts with `/`: a template string that opens with a
 * value then text starting with `/`, or a `+` chain whose first part is not text and whose second is.
 */
function isLeadingBaseUrl(arg: unknown): boolean {
  const v = unwrap(arg);
  if (!isNode(v)) return false;
  if (v.type === "TemplateLiteral") {
    const quasis = nodeArray(v.quasis);
    const text = (i: number): string | null => {
      const c = (quasis[i]?.value as { cooked?: string | null } | undefined)?.cooked;
      return typeof c === "string" ? c : null;
    };
    return nodeArray(v.expressions).length > 0 && text(0) === "" && (text(1) ?? "").startsWith("/");
  }
  if (v.type !== "BinaryExpression" || v.operator !== "+") return false;
  let cur: Node = v;
  for (
    let left = unwrap(cur.left);
    isNode(left) && left.type === "BinaryExpression" && left.operator === "+";
  ) {
    cur = left;
    left = unwrap(cur.left);
  }
  return !isTextNode(cur.left) && (plainText(cur.right) ?? "").startsWith("/");
}

/** Names of HTTP methods and of anything called `fetch` or `request`: protocol vocabulary, no library name. */
const REQUEST_CALLEE_NAME = /fetch|request/i;
const isRequestCalleeName = (name: string): boolean =>
  HTTP_METHODS.includes(name.toLowerCase()) || REQUEST_CALLEE_NAME.test(name);

/** Receivers that hold data and not a client: a name like `params`, `headers`, `cache`, or a `...Map` / `...Set`. */
const DATA_RECEIVER_EXACT = new Set([
  "cfg",
  "config",
  "header",
  "values",
  "params",
  "searchparams",
  "headers",
  "cookies",
  "query",
  "cache",
  "map",
  "set",
  "env",
  "formdata",
]);
const DATA_RECEIVER_SUFFIX = /(?:Map|Set|Cache|Params|Headers|Cookies)$/;
const isDataReceiverName = (name: string): boolean =>
  DATA_RECEIVER_EXACT.has(name.toLowerCase()) || DATA_RECEIVER_SUFFIX.test(name);
const DATA_CONSTRUCTORS = new Set([
  "Map",
  "Set",
  "WeakMap",
  "WeakSet",
  "URLSearchParams",
  "Headers",
  "FormData",
]);
const FUNCTION_TYPES = new Set(["ArrowFunctionExpression", "FunctionExpression"]);

/** What one TypeScript file declares, read once before the call scan (a name may be declared after its use). */
interface FileNames {
  /** Names bound to `new Map(...)`, `new Headers(...)` and the like, as a variable, a class field or `x.name = new ...`. */
  dataReceivers: Set<string>;
  /** Names the file declares as a function (a declaration, or a `const` of a function or arrow expression). */
  functions: Set<string>;
  /** Names the file imports. */
  imports: Set<string>;
}

function collectFileNames(program: readonly Node[]): FileNames {
  const names: FileNames = { dataReceivers: new Set(), functions: new Set(), imports: new Set() };
  const nameOf = (n: unknown): string | null => {
    const v = unwrap(n);
    if (!isNode(v)) return null;
    if (v.type === "Identifier") return v.name as string;
    if (v.type === "MemberExpression" && v.computed !== true && isNode(v.property)) {
      return v.property.type === "Identifier" ? (v.property.name as string) : null;
    }
    return null;
  };
  const isDataNew = (init: unknown): boolean => {
    const v = unwrap(init);
    if (!isNode(v) || v.type !== "NewExpression") return false;
    const c = unwrap(v.callee);
    return isNode(c) && c.type === "Identifier" && DATA_CONSTRUCTORS.has(c.name as string);
  };
  visit(program as Node[], (n) => {
    if (n.type === "ImportDeclaration") {
      for (const sp of nodeArray(n.specifiers)) {
        const local = nameOf(sp.local);
        if (local) names.imports.add(local);
      }
    } else if (n.type === "FunctionDeclaration" || n.type === "TSDeclareFunction") {
      const id = nameOf(n.id);
      if (id) names.functions.add(id);
    } else if (n.type === "VariableDeclarator") {
      const id = nameOf(n.id);
      const init = unwrap(n.init);
      const annotation =
        isNode(n.id) && isNode(n.id.typeAnnotation) ? unwrap(n.id.typeAnnotation.typeAnnotation) : null;
      if (
        id &&
        ((isNode(init) && FUNCTION_TYPES.has(init.type)) ||
          (isNode(annotation) && annotation.type === "TSFunctionType"))
      )
        names.functions.add(id);
      if (id && isDataNew(init)) names.dataReceivers.add(id);
    } else if (n.type === "PropertyDefinition") {
      const key = nameOf(n.key);
      if (key && isDataNew(n.value)) names.dataReceivers.add(key);
    } else if (n.type === "AssignmentExpression") {
      const left = nameOf(n.left);
      if (left && isDataNew(n.right)) names.dataReceivers.add(left);
    }
    return undefined;
  });
  return names;
}

/** The callee of a call as a name: an identifier, or the property of a member call. */
function calleeName(c: Node): string | null {
  if (c.type === "Identifier") return c.name as string;
  if (
    c.type === "MemberExpression" &&
    c.computed !== true &&
    isNode(c.property) &&
    c.property.type === "Identifier"
  )
    return c.property.name as string;
  return null;
}

/** Whether a member call's receiver is data (a Map, headers, `params`, ...) and not a client. */
function hasDataReceiver(c: Node, names: FileNames): boolean {
  if (c.type !== "MemberExpression") return false;
  const obj = unwrap(c.object);
  if (!isNode(obj)) return false;
  let name: string | null = null;
  if (obj.type === "Identifier") name = obj.name as string;
  else if (obj.type === "MemberExpression" && obj.computed !== true && isNode(obj.property))
    name = obj.property.type === "Identifier" ? (obj.property.name as string) : null;
  return name !== null && (names.dataReceivers.has(name) || isDataReceiverName(name));
}

/** A function or arrow expression, or a name (or a member of a name) the file imports or declares as a function. */
function isHandlerLike(a: unknown, names: FileNames): boolean {
  const n = unwrap(a);
  if (!isNode(n)) return false;
  if (FUNCTION_TYPES.has(n.type)) return true;
  const root = n.type === "Identifier" || n.type === "MemberExpression" ? chainRoot(n) : null;
  return root !== null && (names.functions.has(root) || names.imports.has(root));
}

/** A call of a function the file imports or declares (a handler factory), as the last argument. */
function isFactoryCall(a: unknown, names: FileNames): boolean {
  const n = unwrap(a);
  if (!isNode(n) || n.type !== "CallExpression") return false;
  const callee = unwrap(n.callee);
  if (!isNode(callee) || (callee.type !== "Identifier" && callee.type !== "MemberExpression")) return false;
  const root = chainRoot(callee);
  return root !== null && (names.functions.has(root) || names.imports.has(root));
}

/**
 * Whether the arguments after the path of a member call make it a route registration (`app.get("/x", handler)`),
 * which the `http-call` probe lists, and no request. With two arguments the second is a function or arrow expression,
 * or a name (or a member of a name) that the file declares as a function or imports. With three or more, any argument
 * after the path is a function or arrow expression (`app.get("/x", auth(), (req, res) => 0)`), or the last is such a
 * name or a call of such a function (`app.put("/x", auth(), makeHandler({ a: 1 }))`); anything else, a body or options
 * as in `api.post("/users", payload, { headers })`, is a request.
 */
function registersRoute(args: readonly unknown[], names: FileNames): boolean {
  if (args.length < 2) return false;
  if (args.length === 2) return isHandlerLike(args[1], names);
  const last = args[args.length - 1];
  return (
    args.slice(1).some((a) => {
      const n = unwrap(a);
      return isNode(n) && FUNCTION_TYPES.has(n.type);
    }) ||
    isHandlerLike(last, names) ||
    isFactoryCall(last, names)
  );
}

/**
 * The first argument of a call as a request URL shape (see the `http-request` probe), or false. The leading-base shape
 * counts only on a callee named like an HTTP method, `fetch` or `request`. A call on a data receiver
 * (`params.get("/x")`) is no request.
 */
function isRequestCall(callee: unknown, args: readonly unknown[], names: FileNames): boolean {
  const c = unwrap(callee);
  if (!isNode(c)) return false;
  const name = calleeName(c);
  if (name === null || hasDataReceiver(c, names)) return false;
  const first = args[0];
  if (isLeadingBaseUrl(first))
    return isRequestCalleeName(name) && !(c.type === "MemberExpression" && registersRoute(args, names));
  const target = plainText(first) ?? "";
  if (!REQUEST_TARGET.test(target)) return false;
  if (c.type === "Identifier") return name === "fetch";
  if (!REQUEST_METHODS.has(name.toLowerCase())) return false;
  return !(target.startsWith("/") && registersRoute(args, names));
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

  const names = collectFileNames(program);
  let requestSites = 0;
  visit(program, (n) => {
    if (n.type === "CallExpression") {
      const callee = unwrap(n.callee);
      const args = Array.isArray(n.arguments) ? (n.arguments as unknown[]) : [];
      const firstArg = unwrap(args[0]);
      const cName = isNode(callee) ? calleeName(callee) : null;
      if (cName !== null && args.length >= 1 && isSchemaDeclCall(cName) && stringOf(firstArg) !== null) {
        const root = chainRoot(isNode(callee) && callee.type === "MemberExpression" ? callee.object : callee);
        const [a, b] = span(n);
        out.add("schema-decl", "typescript", root ? dependencyOfName(input, root) : "local", "table", a, b);
      }
      if (
        cName !== null &&
        args.length >= 1 &&
        (ROUTE_DEF_CALL.test(cName) || CALL_METHODS.has(cName.toLowerCase())) &&
        isRouteObjectArg(firstArg)
      ) {
        const root = chainRoot(isNode(callee) && callee.type === "MemberExpression" ? callee.object : callee);
        const [a, b] = span(n);
        out.add("http-call", "typescript", root ? dependencyOfName(input, root) : "local", "route", a, b);
      }
      if (
        requestSites < MAX_REQUEST_SITES_PER_FILE &&
        isNode(firstArg) &&
        isRequestCall(callee, args, names)
      ) {
        requestSites++;
        const root = chainRoot(isNode(callee) && callee.type === "MemberExpression" ? callee.object : callee);
        out.add(
          "http-request",
          "typescript",
          root ? dependencyOfName(input, root) : "local",
          "request",
          lines.lineOf(n.start),
          lines.lineOf(Math.max(n.start, firstArg.end - 1)),
        );
      }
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
      if (name !== null && SCHEMA_DECL_NAMES.has(name)) {
        const [a, b] = span(n);
        out.add("schema-decl", "typescript", "local", "table", a, b);
      }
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

const GO_HANDLER_KINDS = new Set(["identifier", "selector_expression", "func_literal"]);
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

const goText = (n: SgNode | null | undefined): string | null =>
  n && goStringKinds.includes(String(n.kind())) ? goUnquote(n.text()) : null;

const isGoPlus = (n: SgNode | null | undefined): boolean =>
  !!n && String(n.kind()) === "binary_expression" && n.field("operator")?.text() === "+";

/** A URL of Go built from an unknown value then a literal starting with `/`: a `+` chain, or `fmt.Sprintf("%s/x", v)`. */
function isGoLeadingBaseUrl(arg: SgNode): boolean {
  if (isGoPlus(arg)) {
    let cur: SgNode = arg;
    for (let left = cur.field("left"); left && isGoPlus(left); left = cur.field("left")) cur = left;
    const first = cur.field("left");
    return !!first && goText(first) === null && (goText(cur.field("right")) ?? "").startsWith("/");
  }
  if (String(arg.kind()) !== "call_expression") return false;
  const fn = arg.field("function");
  if (fn?.text() !== "fmt.Sprintf") return false;
  const format = goText(
    arg
      .field("arguments")
      ?.children()
      .find((c) => c.isNamed()),
  );
  return format !== null && /^%[-+# 0-9.]*[a-zA-Z]\//.test(format);
}

/** The last name of a Go receiver: `cfg`, `r.Header` (`Header`), `r.URL.Query()` (`Query`). */
function goReceiverName(n: SgNode | null): string | null {
  if (!n) return null;
  const k = String(n.kind());
  if (k === "identifier") return n.text();
  if (k === "selector_expression") return n.field("field")?.text() ?? null;
  if (k === "call_expression") return goReceiverName(n.field("function"));
  return null;
}

/**
 * Whether the arguments of a Go call that starts with a variable-led path read as a route registration: exactly two
 * arguments with a handler kind second (`r.Get(prefix+"/x", h)`), or a function literal anywhere. A call with a body or
 * options after the path (`client.Post(base+"/x", contentType, body)`) stays a request.
 */
function goRegistersRoute(args: readonly SgNode[]): boolean {
  if (args.some((a) => String(a.kind()) === "func_literal")) return true;
  return args.length === 2 && GO_HANDLER_KINDS.has(String((args[1] as SgNode).kind()));
}

const GO_REQUEST_NAMES = new Set([...HTTP_METHODS, "do"]);

function probeGo(input: ProbeFileInput, out: Collector): void {
  const root = goRoot(input.source);
  if (!root) return;
  const lineOf = (n: SgNode): [number, number] => [n.range().start.line + 1, n.range().end.line + 1];
  let requestSites = 0;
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
    const receiver = goReceiverName(fn.field("operand"));
    if (
      first &&
      requestSites < MAX_REQUEST_SITES_PER_FILE &&
      !(receiver !== null && isDataReceiverName(receiver)) &&
      ((isGoLeadingBaseUrl(first) &&
        (GO_REQUEST_NAMES.has(lower) || REQUEST_CALLEE_NAME.test(method)) &&
        !goRegistersRoute(args)) ||
        (REQUEST_METHODS.has(lower) &&
          REQUEST_TARGET.test(firstText ?? "") &&
          !(firstText?.startsWith("/") && args[1] && GO_HANDLER_KINDS.has(String(args[1].kind())))))
    ) {
      requestSites++;
      out.add(
        "http-request",
        "go",
        dependency,
        "request",
        call.range().start.line + 1,
        first.range().end.line + 1,
      );
    }
    if (CALL_METHODS.has(lower) && args.length >= 2 && isPathArg(firstText))
      out.add("http-call", "go", dependency, lower, a, b);
    else if (GO_PATH_BUILDERS.has(lower) && args.length === 1 && isPathArg(firstText))
      out.add("http-call", "go", dependency, lower, a, b);
    if (GO_SCHEMA_CALL.test(method) && args.length >= 1 && firstText !== null)
      out.add("schema-decl", "go", dependency, "table", a, b);
    const cls = verbClass(method);
    if (cls && rootName && reachesDependency(input, rootName))
      out.add("access-call", "go", dependency, cls, a, b);
  }
  for (const m of root.findAll({ rule: { kind: "method_declaration" } })) {
    const name = m.field("name");
    if (name?.text() === "TableName" && /return\s+["'`][^"'`]+["'`]/.test(m.text())) {
      const [a, b] = lineOf(m);
      out.add("schema-decl", "go", "local", "table", a, b);
    }
  }
  for (const ts of root.findAll({ rule: { kind: "type_spec" } })) {
    const typeNode = ts.field("type");
    if (typeNode && String(typeNode.kind()) === "struct_type" && GO_DB_TAG.test(typeNode.text())) {
      const [a, b] = lineOf(ts);
      out.add("schema-decl", "go", "local", "table", a, b);
    }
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
  /\.(?:png|jpe?g|gif|webp|ico|svg|pdf|zip|gz|tgz|woff2?|ttf|eot|mp[34]|wasm|lock|lockb|map|min\.js|json|md|mdx|markdown|css|scss|less|snap|log|csv|tsv|txt)$/i;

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

/** Whether a sorted list holds a value in `[lo, hi]`. */
function hasValueIn(sorted: readonly number[] | undefined, lo: number, hi: number): boolean {
  if (!sorted) return false;
  let a = 0;
  let b = sorted.length;
  while (a < b) {
    const mid = (a + b) >> 1;
    if ((sorted[mid] as number) < lo) a = mid + 1;
    else b = mid;
  }
  return a < sorted.length && (sorted[a] as number) <= hi;
}

const lineOfEvidence = (ev: string): { path: string; line: number } | null => {
  const i = ev.lastIndexOf(":");
  const line = Number(ev.slice(i + 1));
  return i > 0 && Number.isInteger(line) ? { path: ev.slice(0, i), line } : null;
};

/**
 * A site is COVERED when an adapter node of its file (its `data.line`), or the `path:line` evidence of a `reads` or
 * `writes` edge, falls inside its line range. An `http-request` site is read differently: a `requests` edge whose
 * evidence names a line of it covers it, and so does a node of its file (any of its `data.line` and `data.lines`)
 * except a `client_call` whose reason is `dynamic_url`: a call recorded as `GET <dynamic>` was not read.
 *
 * The lines are indexed once per file and each site is one binary search per index, so a file of many sites is not
 * quadratic.
 */
export function coveredSites(
  sites: readonly RecipeSite[],
  nodes: readonly AdapterNodeRecord[],
  edges: readonly EdgeRecord[],
): Set<RecipeSite> {
  // `plain`: what the earlier probes read. `request`: what covers an `http-request` site. A node is indexed by its
  // file id and an edge by the repo of its file id and the path in its evidence (a store can hold several repos that
  // share a path).
  const repoOf = (id: string): string => parseId(id)?.repo ?? "";
  const plain = new Map<string, number[]>();
  const request = new Map<string, number[]>();
  const push = (m: Map<string, number[]>, key: string, line: unknown): void => {
    if (typeof line !== "number" || !Number.isFinite(line) || !Number.isInteger(line)) return;
    const l = m.get(key);
    if (l) l.push(line);
    else m.set(key, [line]);
  };
  for (const n of nodes) {
    const key = `n:${n.fileId}`;
    push(plain, key, n.data.line);
    if (n.kind === "client_call" && n.data.reason === "dynamic_url") continue;
    push(request, key, n.data.line);
    if (Array.isArray(n.data.lines)) for (const l of n.data.lines) push(request, key, l);
  }
  for (const e of edges) {
    if (e.kind !== "reads" && e.kind !== "writes" && e.kind !== "requests") continue;
    for (const ev of e.evidence) {
      const at = lineOfEvidence(ev);
      if (!at) continue;
      const key = `e:${repoOf(e.fileId)}:${at.path}`;
      if (e.kind !== "requests") push(plain, key, at.line);
      push(request, key, at.line);
    }
  }
  for (const m of [plain, request]) for (const l of m.values()) l.sort((a, b) => a - b);
  const covered = new Set<RecipeSite>();
  for (const s of sites) {
    const index = s.probe === "http-request" ? request : plain;
    if (
      hasValueIn(index.get(`n:${s.fileId}`), s.startLine, s.endLine) ||
      hasValueIn(index.get(`e:${repoOf(s.fileId)}:${pathOfFileId(s.fileId)}`), s.startLine, s.endLine)
    )
      covered.add(s);
  }
  return covered;
}
