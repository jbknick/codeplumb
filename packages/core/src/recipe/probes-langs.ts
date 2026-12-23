import { type Coll, type Form, readForms, type Sym } from "../lang/clojure/reader.js";
import { grammarAvailable, parseTree, type SyntaxNode } from "../lang/engine/grammar.js";
import { csharpPack, javaPack, pythonPack, rustPack } from "../lang/packs/index.js";
import type { ParsedImport } from "../parse/index.js";
import { isInert } from "./clojure-match.js";
import {
  CALL_METHODS,
  HTTP_METHODS,
  Lines,
  METHOD_PATH,
  SQL_WORD,
  sqlClass,
  verbClass,
} from "./probe-kit.js";
import type { Collector, ProbeFileInput } from "./probes.js";

/**
 * The probes of Java, Python, C#, Rust and Clojure (spec section 5): the same candidate-site idea as for TypeScript and
 * Go, plus `message-handler`, a registration under a name that is not a URL. A probe only says where to look; the recipe
 * decides what a site is. Protocol vocabulary only: no framework, library or vendor name.
 */

export type CommonLanguage = "java" | "python" | "csharp" | "rust" | "clojure";
type GrammarLanguage = Exclude<CommonLanguage, "clojure">;

/** Words that register something under a name. */
const MESSAGE_WORDS = new Set([
  "on",
  "handle",
  "register",
  "subscribe",
  "command",
  "onrequest",
  "onnotification",
]);
/** Words that take a route path besides the HTTP methods. */
const ROUTE_WORDS = new Set(["nest", "mount", "map", "scope", "resource", "context", "path", "re_path"]);
/** Route words that may take the path alone (a group or a resource the handlers are added to later). */
const PREFIX_WORDS = new Set(["group", "scope", "resource", "context", "mount", "nest"]);
/** Decorators that hold a route path even when it does not start with `/`. */
const PATH_DECORATORS = new Set(["route", "requestmapping", "path"]);

/** `GetMapping`, `HttpGet`, `MapGet`, `RequestMethod.GET` and `:get` all read as `get`. */
export function verbOf(name: string): string {
  const last = name.split(/[.:]+/).filter(Boolean).pop() ?? "";
  return last
    .replace(/Mapping$/, "")
    .replace(/^(?:Http|Map|Method)(?=[A-Z])/, "")
    .toLowerCase();
}

/** True for text that reads as a URL or a URL path, so it is a route and not the name of a message. */
const isUrlLike = (s: string): boolean =>
  s.startsWith("/") || s.endsWith("/") || s.includes("://") || METHOD_PATH.test(s);

// ---------------------------------------------------------------------------------------------------------
// Declared dependencies

const norm = (s: string): string => s.toLowerCase().replace(/_/g, "-");

/**
 * The declared dependency a module name belongs to. Manifests name packages and source names modules, so this compares
 * the last part of a dependency (`group/artifact`) with the first parts of the module; no match means local code.
 */
export function dependencyOfModule(module: string, deps: readonly string[]): string | null {
  const parts = norm(module)
    .split(/::|\.|\//)
    .filter(Boolean);
  const first = parts[0];
  if (first === undefined) return null;
  const dotted = parts.join(".");
  const named = deps.map((d) => ({ d, full: norm(d), art: norm(d.split(/[/:]/).pop() ?? d) }));
  const exact = named.find(
    ({ full, art }) =>
      dotted === full || dotted.startsWith(`${full}.`) || dotted === art || dotted.startsWith(`${art}.`),
  );
  if (exact) return exact.d;
  const near = named.find(
    ({ full, art }) =>
      art === first ||
      art.startsWith(`${first}-`) ||
      (full.includes("/") && full.split("/")[0]?.endsWith(`.${first}`)) ||
      parts.slice(1, 3).some((p) => p.length >= 4 && p.replace(/-/g, "") === art.replace(/-/g, "")),
  );
  return near?.d ?? null;
}

const moduleOf = (i: ParsedImport): string[] =>
  i.imported === "*" || i.imported === "" ? [i.specifier] : [i.specifier, `${i.specifier}.${i.imported}`];

function dependencyOfImport(input: ProbeFileInput, imp: ParsedImport): string | null {
  for (const m of moduleOf(imp)) {
    const direct = dependencyOfModule(m, input.ws.deps);
    if (direct) return direct;
  }
  try {
    const t = input.resolver.resolveSpecifier(input.fileId, imp.specifier);
    if (t.kind !== "file") return null;
    for (const i of input.parsedOf?.(t.fileId)?.imports ?? []) {
      const d = dependencyOfModule(i.specifier, input.ws.deps);
      if (d) return d;
    }
  } catch {
    // an unresolvable module is local code
  }
  return null;
}

/** The dependency behind the name a call chain starts on: an imported name, else (a crate path) the name itself. */
function dependencyOfRoot(input: ProbeFileInput, root: string | null): string {
  if (!root) return "local";
  const imp = input.parsed?.imports.find((i) => i.local === root);
  if (imp) return dependencyOfImport(input, imp) ?? "local";
  return input.ws.deps.find((d) => norm(d) === norm(root)) ?? "local";
}

// ---------------------------------------------------------------------------------------------------------
// Java, Python, C#, Rust

interface Grammar {
  pack: typeof javaPack | typeof pythonPack | typeof csharpPack | typeof rustPack;
  call: string;
  strings: readonly string[];
  decorators: readonly string[];
  macro?: string;
}

const GRAMMARS: Record<GrammarLanguage, () => Grammar> = {
  java: () => ({
    pack: javaPack,
    call: "method_invocation",
    strings: ["string_literal"],
    decorators: ["annotation", "marker_annotation"],
  }),
  python: () => ({ pack: pythonPack, call: "call", strings: ["string"], decorators: ["decorator"] }),
  csharp: () => ({
    pack: csharpPack,
    call: "invocation_expression",
    strings: [
      "string_literal",
      "verbatim_string_literal",
      "raw_string_literal",
      "interpolated_string_expression",
    ],
    decorators: ["attribute"],
  }),
  rust: () => ({
    pack: rustPack,
    call: "call_expression",
    strings: ["string_literal", "raw_string_literal"],
    decorators: ["attribute_item"],
    macro: "macro_invocation",
  }),
};

const named = (n: SyntaxNode | null | undefined): SyntaxNode[] => n?.namedChildren() ?? [];
const lastPart = (s: string): string => s.split(/[.:]+/).filter(Boolean).pop() ?? "";

/** The text inside a string literal's quotes, its prefix (`rb`, `@`, `$`, `r#`) dropped. */
function unquote(text: string): string {
  const open = /^[A-Za-z@$]*(#*)("""|"|')/.exec(text);
  if (!open) return text;
  const close = `${open[2]}${open[1]}`;
  const end = text.endsWith(close) ? text.length - close.length : text.length;
  return text.slice(open[0].length, end);
}

const stringIn = (g: Grammar, n: SyntaxNode | undefined): string | null =>
  n && g.strings.includes(n.kind()) ? unquote(n.text()) : null;

/** The identifier a member or call chain starts on (`a` in `a.b(c).d()` and `a::b()`), or null. */
function rootOf(start: SyntaxNode | null): string | null {
  let cur = start;
  for (let i = 0; i < 64 && cur; i++) {
    const kind = cur.kind();
    if (kind === "identifier" || kind === "type_identifier") return cur.text();
    const next =
      cur.field("object") ??
      cur.field("expression") ??
      cur.field("value") ??
      cur.field("function") ??
      cur.field("path") ??
      (kind === "await_expression" || kind === "try_expression" ? (named(cur)[0] ?? null) : null);
    cur = next;
  }
  return null;
}

interface Call {
  name: string;
  nameNode: SyntaxNode;
  root: string | null;
  args: SyntaxNode[];
}

function callOf(language: GrammarLanguage, call: SyntaxNode): Call | null {
  let nameNode: SyntaxNode | null;
  let receiver: SyntaxNode | null = null;
  if (language === "java") {
    nameNode = call.field("name");
    receiver = call.field("object");
  } else {
    let fn = call.field("function");
    if (fn?.kind() === "generic_function") fn = fn.field("function");
    if (!fn) return null;
    const member = fn.field("attribute") ?? fn.field("field") ?? fn.field("name");
    nameNode = member ?? fn;
    if (member)
      receiver = fn.field("object") ?? fn.field("value") ?? fn.field("expression") ?? fn.field("path");
    if (nameNode.kind() === "generic_name") nameNode = named(nameNode)[0] ?? null;
  }
  if (!nameNode || !/identifier$/.test(nameNode.kind())) return null;
  let args = named(call.field("arguments"));
  if (language === "csharp") args = args.map((a) => named(a).at(-1) ?? a);
  return { name: nameNode.text(), nameNode, root: receiver ? rootOf(receiver) : null, args };
}

const HANDLER_KINDS = new Set([
  "identifier",
  "field_access",
  "method_reference",
  "lambda_expression",
  "lambda",
  "attribute",
  "member_access_expression",
  "anonymous_method_expression",
  "scoped_identifier",
  "field_expression",
  "closure_expression",
  "object_creation_expression",
]);

interface Decorator {
  name: string;
  /** The first plain or path-named string argument, or null. */
  text: string | null;
  /** `method = X.GET` of an annotation. */
  method: string | null;
  /** True when it is written as a call (`@a(...)`), or the language has no other form. */
  called: boolean;
}

const PATH_KEYS = new Set(["value", "path", "name", "topic"]);

function decoratorOf(language: GrammarLanguage, g: Grammar, node: SyntaxNode): Decorator | null {
  if (language === "java") {
    const name = lastPart(node.field("name")?.text() ?? "");
    let text: string | null = null;
    let method: string | null = null;
    for (const a of named(node.field("arguments"))) {
      const pair = a.kind() === "element_value_pair";
      const key = pair ? (a.field("key")?.text() ?? "") : "value";
      let value: SyntaxNode | undefined = pair ? (a.field("value") ?? undefined) : a;
      if (value?.kind() === "element_value_array_initializer") value = named(value)[0];
      if (key === "method") method = value?.text() ?? null;
      else if (PATH_KEYS.has(key)) text ??= stringIn(g, value);
    }
    return { name, text, method, called: true };
  }
  if (language === "python") {
    const inner = named(node)[0];
    if (!inner) return null;
    const called = inner.kind() === "call";
    const fn = called ? inner.field("function") : inner;
    const name = lastPart(fn?.text() ?? "");
    const first = called ? named(inner.field("arguments"))[0] : undefined;
    return { name, text: stringIn(g, first), method: null, called };
  }
  if (language === "csharp") {
    const name = lastPart(node.field("name")?.text() ?? "").replace(/Attribute$/, "");
    const list = named(node).find((c) => c.kind() === "attribute_argument_list");
    const first = named(list)[0];
    return { name, text: stringIn(g, named(first).at(-1)), method: null, called: true };
  }
  const attr = named(node)[0];
  const tokens = named(attr).find((c) => c.kind() === "token_tree");
  if (!attr || !tokens) return null;
  const name = lastPart(named(attr)[0]?.text() ?? "");
  return { name, text: stringIn(g, named(tokens)[0]), method: null, called: true };
}

/** The class of a route decorator (its method, else `path`), or null when it declares no route. */
function decoratorClass(language: GrammarLanguage, d: Decorator): string | null {
  const word = d.name.toLowerCase();
  const verb = verbOf(d.name);
  if (HTTP_METHODS.includes(verb)) {
    // A Python decorator named like a method also patches a dotted name in tests and tools: its text must be a path.
    if (language !== "python" || (d.called && (d.text === null || d.text === "" || d.text.includes("/"))))
      return verb;
    return null;
  }
  const method = d.method === null ? null : verbOf(d.method);
  const declares =
    (d.text !== null && (d.text.startsWith("/") || METHOD_PATH.test(d.text))) ||
    (PATH_DECORATORS.has(word) && (d.text !== null || method !== null));
  if (!declares) return null;
  return method !== null && HTTP_METHODS.includes(method) ? method : "path";
}

/** Text that may hold a site; a file without it is not parsed. */
const HINT = new RegExp(
  [
    SQL_WORD.source,
    "[\"'](?:\\^|/)",
    "/[\"']",
    "\\b(?:on|handle|register|subscribe|command|onrequest|onnotification|path)\\b\\s*(?:<[^<>]*>\\s*)?\\(",
    "(?:@|\\[|#\\[|,)\\s*[\\w.:]*(?:get|post|put|patch|delete|head|options|route|mapping|path)",
    "(?:\\.|::)\\s*(?:find|get|select|query|first|where|create|update|delete|insert|upsert|remove|save|exec)\\w*\\s*[(<]",
  ].join("|"),
  "i",
);

export function probeGrammar(input: ProbeFileInput, language: GrammarLanguage, out: Collector): void {
  if (!HINT.test(input.source)) return;
  const g = GRAMMARS[language]();
  if (!grammarAvailable(g.pack)) return;
  let root: SyntaxNode;
  try {
    root = parseTree(g.pack, input.source);
  } catch {
    return;
  }
  const kinds = [g.call, ...g.strings, ...g.decorators, ...(g.macro ? [g.macro] : [])];
  for (const node of root.findAll({ rule: { any: kinds.map((kind) => ({ kind })) } })) {
    const kind = node.kind();
    const range = node.range();
    const [start, end] = [range.start.line + 1, range.end.line + 1];
    if (g.strings.includes(kind)) {
      const cls = sqlClass(unquote(node.text()).replace(/\\[nrt]/g, " "));
      if (cls) out.add("sql-text", language, "local", cls, start, end);
    } else if (g.decorators.includes(kind)) {
      const d = decoratorOf(language, g, node);
      if (!d) continue;
      const cls = decoratorClass(language, d);
      if (cls) out.add("http-decorator", language, "local", cls, start, end);
      const word = d.name.toLowerCase();
      if (MESSAGE_WORDS.has(word) && d.text !== null && d.text !== "" && !isUrlLike(d.text))
        out.add("message-handler", language, "local", word, start, end);
    } else if (kind === g.macro) {
      const name = verbOf(node.field("macro")?.text() ?? "");
      const tokens = named(node).find((c) => c.kind() === "token_tree");
      if (HTTP_METHODS.includes(name) && stringIn(g, named(tokens)[0])?.startsWith("/"))
        out.add("http-decorator", language, "local", name, start, end);
    } else {
      const call = callOf(language, node);
      if (!call) continue;
      const lower = call.name.toLowerCase();
      const word = verbOf(call.name);
      const line = call.nameNode.range().start.line + 1;
      const first = stringIn(g, call.args[0]);
      const dependency = dependencyOfRoot(input, call.root ?? call.name);
      if (first !== null && (CALL_METHODS.has(word) || ROUTE_WORDS.has(word))) {
        const isPath =
          first.startsWith("/") ||
          METHOD_PATH.test(first) ||
          (word === "path" && (first === "" || first.endsWith("/"))) ||
          (word === "re_path" && first.startsWith("^"));
        if (isPath && (call.args.length >= 2 || PREFIX_WORDS.has(word)))
          out.add("http-call", language, dependency, word, line, end);
      }
      const handler = call.args[1];
      if (
        first !== null &&
        first !== "" &&
        !isUrlLike(first) &&
        MESSAGE_WORDS.has(lower) &&
        handler &&
        HANDLER_KINDS.has(handler.kind())
      )
        out.add("message-handler", language, dependency, lower, line, end);
      // `saveAll` and `insert_into` are the verbs `save` and `insert`.
      const cls = verbClass(call.name) ?? verbClass(call.name.split(/_|(?=[A-Z])/)[0] ?? "");
      if (cls && call.root && dependency !== "local")
        out.add("access-call", language, dependency, cls, line, end);
    }
  }
}

// ---------------------------------------------------------------------------------------------------------
// Clojure

const UPPER_METHODS = new Set([...HTTP_METHODS.map((m) => m.toUpperCase()), "ANY"]);
const CLOJURE_ROUTE_HEADS = new Set(["context", "route", "scope", "group"]);
const CLOJURE_HINT = new RegExp(
  `"/|defmethod|${SQL_WORD.source}|/(?:find|get|select|query|first|where|create|update|delete|insert|upsert|remove|save|exec)|:refer`,
  "i",
);

const textOf = (f: Form | undefined): string | null => (f?.t === "str" ? f.text.slice(1, -1) : null);

export function probeClojure(input: ProbeFileInput, out: Collector): void {
  if (!CLOJURE_HINT.test(input.source)) return;
  const lines = new Lines(input.source);
  const imports = input.parsed?.imports ?? [];

  /** The namespace a symbol's alias or `:refer` stands for, and its full name. */
  const resolve = (sym: Sym): { ns: string | null; full: string } => {
    const imp = imports.find((i) => i.local === (sym.ns ?? sym.name));
    const ns = sym.ns !== undefined ? (imp?.specifier ?? sym.ns) : (imp?.specifier ?? null);
    return { ns, full: ns === null ? sym.name : `${ns}/${sym.name}` };
  };
  const dependencyOf = (ns: string | null): string =>
    (ns === null ? null : dependencyOfModule(ns, input.ws.deps)) ?? "local";

  const add = (
    probe: "http-call" | "sql-text" | "access-call" | "message-handler",
    dependency: string,
    cls: string,
    f: Form,
  ): void =>
    out.add(probe, "clojure", dependency, cls, lines.lineOf(f.s), lines.lineOf(Math.max(f.s, f.e - 1)));

  const list = (f: Coll): void => {
    const [head, second, third] = f.items;
    if (head?.t !== "sym") return;
    const path = textOf(second);
    if (head.name === "defmethod" && head.ns === undefined) {
      const dispatch = third?.t === "kw" ? third.text : textOf(third);
      if (second?.t !== "sym" || dispatch === null || isUrlLike(dispatch)) return;
      // One shape per multimethod, however each file spells its namespace.
      const multi = resolve(second);
      add("message-handler", dependencyOf(multi.ns), multi.full, f);
      return;
    }
    const { ns } = resolve(head);
    const lower = head.name.toLowerCase();
    const route =
      UPPER_METHODS.has(head.name) ||
      CLOJURE_ROUTE_HEADS.has(head.name) ||
      (head.ns !== undefined && HTTP_METHODS.includes(head.name) && f.items.length >= 3);
    if (route && path?.startsWith("/")) add("http-call", dependencyOf(ns), lower, f);
    // Trimmed by hand: a `[!*]+$` regex is quadratic on a long run of them.
    let end = head.name.length;
    while (end > 0 && (head.name[end - 1] === "!" || head.name[end - 1] === "*")) end--;
    const cls = verbClass(head.name.slice(0, end));
    if (cls && dependencyOf(ns) !== "local") add("access-call", dependencyOf(ns), cls, f);
  };

  // Recursion is bounded by the reader's MAX_DEPTH. A quoted form is data, not code.
  const walk = (f: Form): void => {
    if (f.t === "str") {
      const cls = sqlClass(f.text.slice(1, -1).replace(/\\[nrt]/g, " "));
      if (cls) add("sql-text", "local", cls, f);
      return;
    }
    if (f.t !== "list" && f.t !== "vec" && f.t !== "map" && f.t !== "set" && f.t !== "rcond") return;
    // A `(comment ...)` holds code that never runs.
    if (f.t === "list" && isInert(f)) return;
    if (f.t === "list") list(f);
    else if (f.t === "vec") {
      const [first, second] = f.items;
      if (textOf(first)?.startsWith("/") && (second?.t === "map" || second?.t === "vec"))
        add("http-call", "local", "route-vector", f);
    }
    for (const x of f.items) walk(x);
  };
  for (const f of readForms(input.source).forms) walk(f);
}
