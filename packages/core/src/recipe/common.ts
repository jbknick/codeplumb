import type { SgNode } from "@ast-grep/napi";
import picomatch from "picomatch";
import type { AdapterFileContext } from "../adapters/framework.js";
import { CLOJURE_EXTENSIONS, CLOJURE_ID } from "../lang/clojure/ids.js";
import type { Form } from "../lang/clojure/reader.js";
import { isSym, itemsOf } from "../lang/clojure/reader.js";
import { grammarAvailable, parseTree } from "../lang/engine/grammar.js";
import type { LanguagePack } from "../lang/engine/pack.js";
import { langIdByExtension } from "../lang/langs.js";
import { csharpPack, javaPack, pythonPack, rustPack } from "../lang/packs/index.js";
import type { WorkspaceRecord } from "../types.js";
import {
  type Bindings,
  type ClojureConstraint,
  type ClojureFile,
  clojureKind,
  matchClojure,
  type RegexNeed,
  type RegexSession,
  readClojure,
  settle,
  textOf,
} from "./clojure-match.js";
import { sqlApplies } from "./data-access.js";
import { type ExampleResult, findRule, whenApplies } from "./engine.js";
import { RegexRunner } from "./helpers/bounded-regex.js";
import { placeholder } from "./helpers/sql-text.js";
import { isTestFile } from "./probes.js";
import {
  type ClojureRule,
  COMMON_LANGUAGES,
  type CommonLanguage,
  type CommonRecipeRule,
  isCommonRule,
  type Recipe,
} from "./schema.js";

/**
 * The rules of Java, Python, C#, Rust and Clojure (spec section 5, "Common rules"). Each language has a small adapter
 * that parses, matches and reads literals; everything after that works on one neutral match, so the routes, tables and
 * messages passes never ask which language a file is.
 */

/** A captured piece of source, the same for every language. */
export interface Captured {
  text: string;
  start: number;
  end: number;
  line: number;
  kind: string;
  /** The value of a string literal (a Clojure keyword: its text without `:`); null otherwise, also when interpolated. */
  string: string | null;
  /** The (possibly dotted) name an identifier spells; null for anything else. */
  name: string | null;
  /** The literal text and the run-time pieces of an interpolated string or a concatenation; null for anything else. */
  template(): Template | null;
  /** The elements of a list literal; empty for anything else. */
  items(): Captured[];
  /** The name of the function a call calls. */
  callee(): string | null;
  /** The arguments of a call; empty for anything else. */
  args(): Captured[];
  isFunction(): boolean;
  /** The node is the name of the declaration it is in (a class name read as a table or model name). */
  isDeclName(): boolean;
}

export type TemplatePart = string | { expr: string };
export type Template = TemplatePart[];

export interface CommonMatch {
  rule: CommonRecipeRule;
  start: number;
  end: number;
  line: number;
  /** The declaration a matched annotation, attribute or decorator is attached to; null for any other match. */
  decl: { start: number; end: number } | null;
  one(capture: string): Captured | undefined;
  many(capture: string): Captured[];
  /** The regex constraints the match still has to pass (Clojure rules). */
  needs?: readonly RegexNeed[] | undefined;
}

/** A string of the file as SQL text reads it: run-time pieces are `\0n\0` placeholders into `exprs`. */
export interface SqlString {
  start: number;
  line: number;
  text: string;
  exprs: string[];
}

export interface ParsedCommon {
  match(rule: CommonRecipeRule): { matches: CommonMatch[]; error?: string };
  /** The matches before the regex constraints are tested: a match carries what it still has to pass. */
  candidates(rule: CommonRecipeRule): { matches: CommonMatch[]; error?: string };
  strings(): SqlString[];
  /**
   * The string a name stands for where it is used at `at`: a module, class or static level constant of the file that
   * no parameter or local of a function around `at` shadows.
   */
  constant(name: string, at: number): string | undefined;
}

interface LangAdapter {
  available(): boolean;
  parse(source: string, session: RegexSession): ParsedCommon;
  /** The sources an example snippet may stand for. */
  snippets(snippet: string): string[];
}

// ---------------------------------------------------------------------------------------------------------
// Literals

const ESCAPES: Record<string, string> = { n: "\n", t: "\t", r: "\r", "0": "\0", b: "\b", f: "\f" };

function decodeEscapes(body: string): string {
  return body.replace(
    /\\(u\{([0-9a-fA-F]{1,6})\}|u([0-9a-fA-F]{4})|x([0-9a-fA-F]{2})|[\s\S])/g,
    (whole, c: string, braced: string, u4: string, x2: string) => {
      const hex = braced ?? u4 ?? x2;
      if (hex !== undefined) {
        const code = Number.parseInt(hex, 16);
        return code <= 0x10ffff ? String.fromCodePoint(code) : whole;
      }
      if (c === "\n") return "";
      return ESCAPES[c] ?? c;
    },
  );
}

/** Splits an interpolated body at its `{expr}` pieces; `{{` and `}}` are braces. */
function interpolate(body: string, value: (s: string) => string): Template {
  const out: Template = [];
  let text = "";
  for (let i = 0; i < body.length; i++) {
    const c = body[i] as string;
    if ((c === "{" || c === "}") && body[i + 1] === c) {
      text += c;
      i++;
    } else if (c === "{") {
      let depth = 1;
      let j = i + 1;
      for (; j < body.length && depth > 0; j++) depth += body[j] === "{" ? 1 : body[j] === "}" ? -1 : 0;
      if (text) out.push(value(text));
      text = "";
      out.push({ expr: body.slice(i + 1, j - 1).replace(/[:!].*$/s, "") });
      i = j - 1;
    } else text += c;
  }
  if (text) out.push(value(text));
  return out;
}

/** A text block without its delimiters and incidental indentation. */
function textBlock(body: string): string {
  const lines = body.replace(/^[ \t]*\r?\n/, "").split("\n");
  const indents = lines.filter((l) => l.trim() !== "").map((l) => /^[ \t]*/.exec(l)?.[0].length ?? 0);
  const cut = indents.length > 0 ? Math.min(...indents) : 0;
  return lines.map((l) => l.slice(cut)).join("\n");
}

/** A string literal as parts: one text part for a plain literal. Null when the node is not a string. */
type ReadString = (kind: string, text: string) => Template | null;

const javaString: ReadString = (kind, text) => {
  if (kind !== "string_literal") return null;
  if (text.startsWith('"""')) return [decodeEscapes(textBlock(text.slice(3, -3)))];
  return [decodeEscapes(text.slice(1, -1))];
};

const pythonString: ReadString = (kind, text) => {
  if (kind !== "string") return null;
  const m = /^([A-Za-z]*)("""|'''|"|')([\s\S]*)\2$/.exec(text);
  if (!m) return null;
  const prefix = (m[1] as string).toLowerCase();
  const value = prefix.includes("r") ? (s: string) => s : decodeEscapes;
  const body = m[3] as string;
  return /[ft]/.test(prefix) ? interpolate(body, value) : [value(body)];
};

const csharpString: ReadString = (kind, text) => {
  if (kind === "string_literal") return [decodeEscapes(text.replace(/u8$/i, "").slice(1, -1))];
  if (kind === "verbatim_string_literal") return [text.slice(2, -1).replaceAll('""', '"')];
  if (kind === "raw_string_literal") {
    const quotes = /^"+/.exec(text)?.[0].length ?? 3;
    return [textBlock(text.slice(quotes, -quotes))];
  }
  if (kind !== "interpolated_string_expression") return null;
  // The quotes are counted by hand: a back-reference would backtrack over a long run of them.
  const prefix = /^[$@]+/.exec(text)?.[0];
  if (!prefix) return null;
  let quotes = 0;
  while (text[prefix.length + quotes] === '"') quotes++;
  const end = text.length - quotes;
  if (quotes === 0 || end < prefix.length + quotes || !text.endsWith('"'.repeat(quotes))) return null;
  const verbatim = prefix.includes("@") || quotes >= 3;
  const body = text.slice(prefix.length + quotes, end);
  return interpolate(body, verbatim ? (s) => s.replaceAll('""', '"') : decodeEscapes);
};

const rustString: ReadString = (kind, text) => {
  if (kind === "raw_string_literal") {
    const m = /^[bc]?r(#*)"([\s\S]*)"\1$/.exec(text);
    return m ? [m[2] as string] : null;
  }
  if (kind !== "string_literal") return null;
  return [decodeEscapes(text.replace(/^[bc]/, "").slice(1, -1))];
};

const plainValue = (t: Template | null): string | null =>
  t?.every((p) => typeof p === "string") ? t.join("") : null;

// ---------------------------------------------------------------------------------------------------------
// Grammar languages (ast-grep)

interface Grammar {
  pack: LanguagePack;
  string: ReadString;
  /** The declaration an annotation, attribute or decorator around (or at) `n` is attached to. */
  attached(n: SgNode, cache: Siblings): SgNode | null;
  wraps(snippet: string): string[];
  concat: string;
  /** The node kinds of a string literal. */
  stringKinds: string[];
  /** The node kinds that bind a name to a value. */
  constantKinds: string[];
  /** The node kinds that hold module, class or static level bindings. No function or block of one is in the list. */
  containers: ReadonlySet<string>;
  functionKinds: string[];
  /** The node kinds that bind a parameter or a local inside a function, with the field that holds the name. */
  binders: ReadonlyMap<string, string | null>;
  /** The node kinds that bind a local constant, or (Python) may change one, beside `binders`. */
  localKinds: string[];
  /** Python: the pattern kinds an assigned name may sit in. Anything else on the left (`a.b`, `a[b]`) binds none. */
  patternKinds?: ReadonlySet<string>;
  /** The node kind a local constant is scoped to: a use outside it does not see it. */
  blockKind?: string;
  /** Whether the one binding of a name in a function makes it a constant for a use at `at`. */
  isLocalConstant(binding: SgNode, at: number): boolean;
}

const kindOf = (n: SgNode): string => String(n.kind());
const named = (n: SgNode): SgNode[] =>
  n.children().filter((c) => c.isNamed() && !kindOf(c).endsWith("comment"));
const sameRange = (a: SgNode, b: SgNode): boolean =>
  a.range().start.index === b.range().start.index && a.range().end.index === b.range().end.index;

/** The nearest node of the given kinds at or above `n`, without passing a body or a block. */
function holder(n: SgNode, kinds: ReadonlySet<string>): SgNode | null {
  for (let a: SgNode | null = n; a; a = a.parent()) {
    const k = kindOf(a);
    if (kinds.has(k)) return a;
    if (k === "block" || k.endsWith("_body") || k === "declaration_list") return null;
  }
  return null;
}

/** For each parent of an attribute: the item each of its children belongs to, listed once per parsed file. */
type Siblings = Map<string, Map<number, SgNode | null>>;

/** The first sibling after each child that is not itself an attribute, by the child's start. */
function attributedItems(parent: SgNode): Map<number, SgNode | null> {
  const out = new Map<number, SgNode | null>();
  const siblings = named(parent);
  let item: SgNode | null = null;
  for (let i = siblings.length - 1; i >= 0; i--) {
    const s = siblings[i] as SgNode;
    out.set(s.range().start.index, item);
    if (kindOf(s) !== "attribute_item") item = s;
  }
  return out;
}

const JAVA_ANNOTATIONS = new Set(["annotation", "marker_annotation"]);
const CSHARP_ATTRIBUTES = new Set(["attribute_list"]);
const PYTHON_DECORATORS = new Set(["decorator"]);
const RUST_ATTRIBUTES = new Set(["attribute_item"]);

const CALL_KINDS = new Set(["call_expression", "call", "invocation_expression", "method_invocation"]);
const LIST_KINDS = new Set([
  "array_initializer",
  "element_value_array_initializer",
  "list",
  "tuple",
  "set",
  "array_expression",
  "initializer_expression",
  "collection_expression",
  "implicit_array_creation_expression",
  "array_creation_expression",
]);
const FUNCTION_KINDS = new Set([
  "lambda",
  "lambda_expression",
  "closure_expression",
  "anonymous_method_expression",
]);
const TYPE_DECL = /^(class|struct|record|enum|interface|trait)_(declaration|definition|item)$/;
const NAME = /^@?[A-Za-z_]\w*(?:(?:\.|::|\?\.)[A-Za-z_]\w*)*$/;

const nameOf = (text: string): string | null =>
  NAME.test(text) ? text.replace(/::|\?\./g, ".").replace(/^@/, "") : null;

const GRAMMARS: Record<Exclude<CommonLanguage, "clojure">, Grammar> = {
  java: {
    pack: javaPack,
    string: javaString,
    attached: (n) => {
      const a = holder(n, JAVA_ANNOTATIONS);
      const mods = a?.parent();
      return mods && kindOf(mods) === "modifiers" ? mods.parent() : null;
    },
    wraps: (s) => [s, `class _C {\n${s}\n}`, `class _C {\nvoid _m() {\n${s}\n}\n}`],
    concat: "binary_expression",
    constantKinds: ["variable_declarator"],
    stringKinds: ["string_literal"],
    containers: new Set([
      "program",
      "class_declaration",
      "interface_declaration",
      "enum_declaration",
      "record_declaration",
      "class_body",
      "interface_body",
      "enum_body",
      "enum_body_declarations",
      "field_declaration",
      "constant_declaration",
    ]),
    functionKinds: ["method_declaration", "constructor_declaration", "lambda_expression"],
    binders: new Map([
      ["formal_parameter", "name"],
      ["variable_declarator", "name"],
      ["enhanced_for_statement", "name"],
      ["catch_formal_parameter", "name"],
      ["inferred_parameters", null],
      ["lambda_expression", "parameters"],
    ]),
    localKinds: [],
    isLocalConstant: () => false,
  },
  python: {
    pack: pythonPack,
    string: pythonString,
    attached: (n) => {
      const d = holder(n, PYTHON_DECORATORS);
      return d?.parent()?.field("definition") ?? null;
    },
    wraps: (s) => {
      // An indented snippet (a method with its decorator) is moved to the margin, or given a class to sit in.
      const indent = /^[ \t]*(?=\S)/m.exec(s)?.[0] ?? "";
      const flat = indent ? s.replace(new RegExp(`^${indent}`, "gm"), "") : s;
      return [flat];
    },
    concat: "binary_operator",
    constantKinds: ["assignment"],
    stringKinds: ["string", "concatenated_string"],
    containers: new Set([
      "module",
      "class_definition",
      "block",
      "decorated_definition",
      "expression_statement",
      "if_statement",
      "elif_clause",
      "else_clause",
      "try_statement",
      "except_clause",
      "finally_clause",
      "with_statement",
    ]),
    functionKinds: ["function_definition", "lambda"],
    binders: new Map([
      ["parameters", null],
      ["lambda_parameters", null],
      ["assignment", "left"],
      ["for_statement", "left"],
      ["for_in_clause", "left"],
      ["as_pattern_target", null],
      ["named_expression", "name"],
    ]),
    localKinds: ["augmented_assignment"],
    patternKinds: new Set([
      "pattern_list",
      "tuple_pattern",
      "list_pattern",
      "list_splat_pattern",
      "dictionary_splat_pattern",
      "typed_parameter",
      "tuple",
      "list",
      "expression_list",
      "parenthesized_expression",
    ]),
    // A name a tuple binds is never read: its value is not the whole right side.
    isLocalConstant: (b, at) =>
      kindOf(b) === "assignment" &&
      kindOf(b.field("left") as SgNode) === "identifier" &&
      b.range().end.index <= at,
  },
  csharp: {
    pack: csharpPack,
    string: csharpString,
    attached: (n) => holder(n, CSHARP_ATTRIBUTES)?.parent() ?? null,
    wraps: (s) => [s, `class _C {\n${s}\n}`, `class _C {\nvoid _M() {\n${s}\n}\n}`],
    concat: "binary_expression",
    constantKinds: ["variable_declarator"],
    stringKinds: [
      "string_literal",
      "verbatim_string_literal",
      "raw_string_literal",
      "interpolated_string_expression",
    ],
    containers: new Set([
      "compilation_unit",
      "global_statement",
      "local_declaration_statement",
      "namespace_declaration",
      "file_scoped_namespace_declaration",
      "declaration_list",
      "class_declaration",
      "struct_declaration",
      "record_declaration",
      "interface_declaration",
      "field_declaration",
      "variable_declaration",
    ]),
    functionKinds: [
      "method_declaration",
      "constructor_declaration",
      "local_function_statement",
      "lambda_expression",
      "anonymous_method_expression",
      "accessor_declaration",
    ],
    binders: new Map([
      ["parameter", "name"],
      ["implicit_parameter", null],
      ["variable_declarator", "name"],
      ["foreach_statement", "left"],
    ]),
    localKinds: [],
    blockKind: "block",
    isLocalConstant: (b) => {
      const declaration = b.parent()?.parent();
      return (
        declaration !== null &&
        declaration !== undefined &&
        named(declaration).some((c) => kindOf(c) === "modifier" && c.text() === "const")
      );
    },
  },
  rust: {
    pack: rustPack,
    string: rustString,
    attached: (n, cache) => {
      const item = holder(n, RUST_ATTRIBUTES);
      const around = item?.parent();
      if (!item || !around) return null;
      const range = around.range();
      const key = `${range.start.index}:${range.end.index}`;
      let items = cache.get(key);
      if (!items) {
        items = attributedItems(around);
        cache.set(key, items);
      }
      return items.get(item.range().start.index) ?? null;
    },
    wraps: (s) => [s, `fn _f() {\n${s}\n}`, `impl _S {\n${s}\n}`],
    concat: "binary_expression",
    constantKinds: ["const_item", "static_item"],
    stringKinds: ["string_literal", "raw_string_literal"],
    containers: new Set(["source_file", "mod_item", "impl_item", "trait_item", "declaration_list"]),
    functionKinds: ["function_item", "closure_expression"],
    binders: new Map([
      ["parameter", "pattern"],
      ["closure_parameters", null],
      ["let_declaration", "pattern"],
      ["for_expression", "pattern"],
    ]),
    localKinds: ["const_item", "static_item"],
    blockKind: "block",
    isLocalConstant: (b) => kindOf(b) === "const_item" || kindOf(b) === "static_item",
  },
};

const rootParsers = (g: Grammar, source: string): SgNode => parseTree(g.pack, source) as unknown as SgNode;

const rangeOf = (n: SgNode): string => {
  const r = n.range();
  return `${r.start.index}:${r.end.index}`;
};

const isPlus = (g: Grammar, n: SgNode): boolean =>
  kindOf(n) === g.concat && n.field("operator")?.text() === "+";

/** The most operands read of one concatenation: far above real code, and only the end is lost past it. */
const OPERANDS_MAX = 20_000;

/**
 * `+` operands of a (nested) concatenation, left to right, without recursion: a chain is as deep as it is long.
 * `seen` collects the ranges of every node of the chain.
 */
function operands(g: Grammar, n: SgNode, seen?: Set<string>): SgNode[] {
  const out: SgNode[] = [];
  const stack = [n];
  while (stack.length > 0 && out.length < OPERANDS_MAX) {
    const next = stack.pop() as SgNode;
    seen?.add(rangeOf(next));
    if (kindOf(next) === "parenthesized_expression") {
      const inner = named(next)[0];
      if (inner) {
        stack.push(inner);
        continue;
      }
    } else if (isPlus(g, next)) {
      const l = next.field("left");
      const r = next.field("right");
      if (l && r) {
        stack.push(r, l);
        continue;
      }
    }
    out.push(next);
  }
  return out;
}

/** The string node's parts, also of adjacent Python literals. */
function partsOf(g: Grammar, n: SgNode): Template | null {
  if (kindOf(n) === "concatenated_string") {
    const all = named(n).map((c) => partsOf(g, c));
    return all.every((p) => p !== null) ? all.flatMap((p) => p as Template) : null;
  }
  return g.string(kindOf(n), n.text());
}

function templateOf(g: Grammar, n: SgNode): Template | null {
  const own = partsOf(g, n);
  if (own) return own;
  const ops = operands(g, n);
  if (ops.length < 2) return null;
  const parts = ops.map((o) => partsOf(g, o) ?? [{ expr: o.text() }]);
  return parts.flat();
}

/** A C# argument node is only a holder: what a rule means by `$P` there is the expression in it. */
const ARGUMENT_KINDS = new Set(["argument", "attribute_argument"]);

function captured(g: Grammar, node: SgNode): Captured {
  const only = ARGUMENT_KINDS.has(kindOf(node)) ? named(node) : [];
  const n = only.length === 1 ? (only[0] as SgNode) : node;
  const r = n.range();
  const kind = kindOf(n);
  const text = n.text();
  const string = plainValue(partsOf(g, n));
  return {
    text,
    start: r.start.index,
    end: r.end.index,
    line: r.start.line + 1,
    kind,
    string,
    name: string === null ? nameOf(text) : null,
    template: () => templateOf(g, n),
    items: () => {
      if (!LIST_KINDS.has(kind)) return [];
      const init = named(n).find((c) => kindOf(c) === "initializer_expression");
      return named(init ?? n).map((c) => captured(g, c));
    },
    callee: () => {
      if (!CALL_KINDS.has(kind)) return null;
      if (kind === "method_invocation") {
        const object = n.field("object")?.text();
        const method = n.field("name")?.text();
        return method ? nameOf(object ? `${object}.${method}` : method) : null;
      }
      const fn = n.field("function");
      return fn ? nameOf(fn.text()) : null;
    },
    args: () => {
      const list = CALL_KINDS.has(kind) ? n.field("arguments") : null;
      return list ? named(list).map((c) => captured(g, c)) : [];
    },
    isFunction: () => FUNCTION_KINDS.has(kind),
    isDeclName: () => {
      const p = n.parent();
      const name = p && TYPE_DECL.test(kindOf(p)) ? p.field("name") : null;
      return name !== null && name !== undefined && sameRange(name, n);
    },
  };
}

/** The line of the called name, so a call in a chain that starts lines above is placed where it is written. */
function callLine(n: SgNode): number | null {
  if (!CALL_KINDS.has(kindOf(n))) return null;
  let fn = n.field("function");
  if (fn && kindOf(fn) === "generic_function") fn = fn.field("function");
  const name =
    kindOf(n) === "method_invocation"
      ? n.field("name")
      : (fn?.field("field") ?? fn?.field("attribute") ?? fn?.field("name") ?? fn);
  return name ? name.range().start.line + 1 : null;
}

function grammarMatch(g: Grammar, rule: CommonRecipeRule, node: SgNode, cache: Siblings): CommonMatch {
  const r = node.range();
  const attached = g.attached(node, cache);
  const at = attached?.range();
  const many = (c: string): Captured[] => {
    if (!c || c.startsWith("=")) return [];
    if (c.startsWith("$$$"))
      return node
        .getMultipleMatches(c.slice(3))
        .filter((x) => x.isNamed() && !kindOf(x).endsWith("comment"))
        .map((x) => captured(g, x));
    const x = node.getMatch(c.slice(1));
    return x ? [captured(g, x)] : [];
  };
  return {
    rule,
    start: r.start.index,
    end: r.end.index,
    line: callLine(node) ?? r.start.line + 1,
    decl: at ? { start: at.start.index, end: at.end.index } : null,
    one: (c) => many(c)[0],
    many,
  };
}

/** The strings of a file as SQL text reads them: each literal, or the whole `+` chain it is a part of, once. */
function sqlStrings(g: Grammar, root: SgNode): SqlString[] {
  const out: SqlString[] = [];
  const seen = new Set<string>();
  // In source order an outer node comes before the nodes in it, so a chain is read from its top, once.
  for (const n of root.findAll({ rule: { any: [g.concat, ...g.stringKinds].map((kind) => ({ kind })) } })) {
    const key = rangeOf(n);
    if (seen.has(key)) continue;
    const chain = kindOf(n) === g.concat;
    if (chain && !isPlus(g, n)) continue;
    let ops = [n];
    if (chain) ops = operands(g, n, seen);
    else if (kindOf(n) === "concatenated_string") for (const c of named(n)) seen.add(rangeOf(c));
    const parts = ops.map((o) => partsOf(g, o));
    if (parts.every((p) => p === null)) continue;
    let text = "";
    const exprs: string[] = [];
    for (let i = 0; i < ops.length; i++) {
      for (const part of parts[i] ?? [{ expr: (ops[i] as SgNode).text() }]) {
        if (typeof part === "string") text += part;
        else {
          exprs.push(part.expr);
          text += placeholder(exprs.length - 1);
        }
      }
    }
    const start = n.range().start;
    out.push({ start: start.index, line: start.line + 1, text, exprs });
  }
  return out;
}

/** The names a pattern binds: an identifier, or one directly inside a tuple or a list, however deep. */
function patternNames(node: SgNode, patterns: ReadonlySet<string>): string[] {
  if (kindOf(node) === "identifier") return [node.text()];
  return patterns.has(kindOf(node)) ? named(node).flatMap((c) => patternNames(c, patterns)) : [];
}

/** The dotted names in an assignment target: `a.b` alone or in a tuple. A subscript binds nothing. */
function dottedNames(node: SgNode, patterns: ReadonlySet<string>): string[] {
  if (kindOf(node) === "attribute") return [node.text()];
  return patterns.has(kindOf(node)) ? named(node).flatMap((c) => dottedNames(c, patterns)) : [];
}

/** Python: the names a `global` statement rebinds, those the function that holds the statement also assigns. */
function rebound(g: Grammar, statement: SgNode, assigned: Map<number, Map<string, SgNode[]>>): string[] {
  let fn = statement.parent();
  while (fn && !g.functionKinds.includes(kindOf(fn))) fn = fn.parent();
  if (!fn) return [];
  const start = fn.range().start.index;
  const own = assigned.get(start) ?? ownBindings(g, fn);
  assigned.set(start, own);
  return named(statement)
    .map((c) => c.text())
    .filter((name) => own.has(name));
}

/**
 * The module, class and static level string constants: nothing a function or a block binds is one. For Python, a name
 * that a function rebinds through `global` or that a tuple assigns is unknown, and `inFunction` leaves out class
 * bodies, whose names a method does not see.
 */
function moduleConstants(g: Grammar, root: SgNode, inFunction: boolean): Map<string, string> {
  const values = new Map<string, string | null>();
  const binds = new Set(g.constantKinds);
  if (g.patternKinds) {
    const assigned = new Map<number, Map<string, SgNode[]>>();
    for (const statement of root.findAll({ rule: { kind: "global_statement" } }))
      for (const name of rebound(g, statement, assigned)) values.set(name, null);
  }
  const stack = [root];
  while (stack.length > 0) {
    const n = stack.pop() as SgNode;
    const kind = kindOf(n);
    if (binds.has(kind)) {
      const name = n.field("name") ?? n.field("left");
      const value = n.field("value") ?? n.field("right") ?? (named(n).length > 1 ? named(n).at(-1) : null);
      if (!name || !value) continue;
      if (g.patternKinds && kindOf(name) !== "identifier" && kindOf(name) !== "attribute") {
        const patterns = g.patternKinds;
        for (const bound of [...patternNames(name, patterns), ...dottedNames(name, patterns)])
          values.set(bound, null);
        continue;
      }
      if (!NAME.test(name.text())) continue;
      const s = plainValue(partsOf(g, value));
      const prev = values.get(name.text());
      // A name given two different values is not a constant.
      values.set(name.text(), prev !== undefined && prev !== s ? null : s);
    } else if (g.containers.has(kind) && !(inFunction && g.patternKinds && kind === "class_definition")) {
      for (const c of named(n)) stack.push(c);
    }
  }
  return new Map([...values].filter((e): e is [string, string] => e[1] !== null));
}

/** The string a name bound in a function stands for at `at`, when the language makes it a constant there. */
function localConstant(g: Grammar, bindings: readonly Binding[], at: number): string | null {
  const only = bindings.length === 1 ? bindings[0]?.node : undefined;
  if (!only || !g.isLocalConstant(only, at)) return null;
  const value = only.field("value") ?? only.field("right") ?? named(only).at(-1);
  return value ? plainValue(partsOf(g, value)) : null;
}

/** A binding in a function, and the range of the innermost block or class body in the function that limits it. */
interface Binding {
  node: SgNode;
  start: number;
  end: number;
}

/**
 * Where the uses that see a binding are: in its innermost block (Rust, C#) or class body (Python) inside `fn`, else
 * anywhere. Found once per binding, because a function can bind and use one name thousands of times.
 */
function scoped(g: Grammar, fn: SgNode, node: SgNode): Binding {
  const limit = g.blockKind ?? (g.patternKinds ? "class_definition" : undefined);
  for (let p = limit ? node.parent() : null; p && !sameRange(p, fn); p = p.parent()) {
    if (kindOf(p) !== limit) continue;
    const r = p.range();
    return { node, start: r.start.index, end: r.end.index };
  }
  return { node, start: 0, end: Number.POSITIVE_INFINITY };
}

/** What a function binds itself (not what a function inside it binds): the bindings of each name, in source order. */
function ownBindings(g: Grammar, fn: SgNode): Map<string, SgNode[]> {
  const out = new Map<string, SgNode[]>();
  const add = (name: string, node: SgNode): void => {
    const list = out.get(name);
    if (list) list.push(node);
    else out.set(name, [node]);
  };
  const functions = new Set(g.functionKinds);
  const own = (n: SgNode): boolean => {
    let p = n.parent();
    while (p && !functions.has(kindOf(p))) p = p.parent();
    return p !== null && sameRange(p, fn);
  };
  const kinds = [...g.binders.keys(), ...g.localKinds].map((kind) => ({ kind }));
  for (const n of fn.findAll({ rule: { any: kinds } })) {
    if (!own(n)) continue;
    const field = g.binders.get(kindOf(n));
    const holders = field
      ? [n.field(field)]
      : g.localKinds.includes(kindOf(n))
        ? [n.field("name") ?? n.field("left")]
        : named(n);
    for (const h of holders) {
      if (!h) continue;
      // A parameter node holds its name in a field, or as its first child; a pattern holds several.
      const inner = h.field("name") ?? h.field("pattern") ?? h;
      if (g.patternKinds) for (const name of patternNames(inner, g.patternKinds)) add(name, n);
      else if (kindOf(inner) === "identifier") add(inner.text(), n);
      else for (const c of named(inner)) if (kindOf(c) === "identifier") add(c.text(), n);
    }
  }
  return out;
}

/**
 * The bindings of a function, where a name that a `nonlocal` statement, or a `global` one in a function that assigns it,
 * rebinds in the function or inside it counts as bound once more, so that it is never read as a constant.
 */
function boundIn(g: Grammar, fn: SgNode): Map<string, SgNode[]> {
  const out = ownBindings(g, fn);
  if (!g.patternKinds) return out;
  const add = (name: string, node: SgNode): void => {
    const list = out.get(name);
    if (list) list.push(node);
    else out.set(name, [node]);
  };
  const assigned = new Map<number, Map<string, SgNode[]>>();
  for (const statement of fn.findAll({ rule: { kind: "global_statement" } }))
    for (const name of rebound(g, statement, assigned)) add(name, statement);
  for (const statement of fn.findAll({ rule: { kind: "nonlocal_statement" } }))
    for (const c of named(statement)) add(c.text(), statement);
  return out;
}

function grammarAdapter(g: Grammar): LangAdapter {
  return {
    available: () => grammarAvailable(g.pack),
    snippets: (s) => g.wraps(s),
    parse(source) {
      const root = rootParsers(g, source);
      const cache: Siblings = new Map();
      let consts: Map<string, string> | undefined;
      let seenInFunctions: Map<string, string> | undefined;
      let functions:
        | { start: number; end: number; node: SgNode; bound?: Map<string, Binding[]> }[]
        | undefined;
      const match = (rule: CommonRecipeRule) => {
        const found = findRule(rule as { rule: Record<string, unknown>; constraints?: never }, root);
        return {
          matches: found.nodes.map((n) => grammarMatch(g, rule, n, cache)),
          ...(found.error ? { error: found.error } : {}),
        };
      };
      return {
        match,
        candidates: match,
        strings: () => sqlStrings(g, root),
        constant(name, at) {
          functions ??= root
            .findAll({ rule: { any: g.functionKinds.map((kind) => ({ kind })) } })
            .map((node) => {
              // Python reads parameter defaults where the function stands, so only its body is inside it.
              const r = ((g.patternKinds && node.field("body")) || node).range();
              return { start: r.start.index, end: r.end.index, node };
            })
            .sort((a, b) => a.end - a.start - (b.end - b.start));
          // Innermost first: the first function that binds the name decides.
          let inFunction = false;
          for (const f of functions) {
            if (at < f.start || at >= f.end) continue;
            inFunction = true;
            f.bound ??= new Map(
              [...boundIn(g, f.node)].map(([n, nodes]) => [n, nodes.map((b) => scoped(g, f.node, b))]),
            );
            const bindings = f.bound.get(name)?.filter((b) => b.start <= at && at < b.end);
            if (bindings?.length) return localConstant(g, bindings, at) ?? undefined;
          }
          if (inFunction) {
            seenInFunctions ??= moduleConstants(g, root, true);
            return seenInFunctions.get(name);
          }
          consts ??= moduleConstants(g, root, false);
          return consts.get(name);
        },
      };
    },
  };
}

// ---------------------------------------------------------------------------------------------------------
// Clojure

const clojureString = (file: ClojureFile, f: Form): string | null =>
  f.t === "str" && file.source[f.s] !== "#" ? decodeEscapes(f.text.slice(1, -1)) : null;

/** `(str "a" x)` as literal text and run-time pieces. */
function strCall(file: ClojureFile, f: Form): Template | null {
  if (f.t !== "list" || !isSym(f.items[0], "str")) return null;
  const rest = f.items.slice(1);
  if (!rest.some((x) => clojureString(file, x) !== null)) return null;
  return rest.map((x) => clojureString(file, x) ?? { expr: textOf(file, x) });
}

function clojureCaptured(file: ClojureFile, f: Form): Captured {
  const kind = f.t === "quote" ? "quote" : clojureKind(file, f);
  const string = f.t === "kw" ? f.text.replace(/^:+/, "") : clojureString(file, f);
  const head = f.t === "list" ? f.items[0] : undefined;
  const headText = head?.t === "sym" ? textOf(file, head) : null;
  return {
    text: textOf(file, f),
    start: f.s,
    end: f.e,
    line: file.lines.lineOf(f.s),
    kind,
    string,
    name: f.t === "sym" ? textOf(file, f) : null,
    template: () => (string !== null ? [string] : strCall(file, f)),
    items: () =>
      f.t === "vec" || f.t === "set" || f.t === "list" ? itemsOf(f).map((x) => clojureCaptured(file, x)) : [],
    callee: () => headText,
    args: () => (f.t === "list" ? f.items.slice(1).map((x) => clojureCaptured(file, x)) : []),
    isFunction: () => f.t === "list" && (f.anon === true || headText === "fn" || headText === "fn*"),
    isDeclName: () => {
      const p = file.parent.get(f);
      const h = p?.t === "list" ? p.items[0] : undefined;
      return h?.t === "sym" && h.name.startsWith("def") && p !== undefined && itemsOf(p)[1] === f;
    },
  };
}

function clojureMatchOf(
  file: ClojureFile,
  rule: CommonRecipeRule,
  form: Form,
  bindings: Bindings,
): CommonMatch {
  const many = (c: string): Captured[] => {
    if (!c || c.startsWith("=")) return [];
    if (c.startsWith("$$$"))
      return (bindings.many.get(c.slice(3)) ?? []).map((f) => clojureCaptured(file, f));
    const f = bindings.one.get(c.slice(1));
    return f ? [clojureCaptured(file, f)] : [];
  };
  return {
    rule,
    start: form.s,
    end: form.e,
    line: file.lines.lineOf(form.s),
    decl: null,
    one: (c) => many(c)[0],
    many,
  };
}

/** Forms that bind names in pairs, and forms that take parameters. */
const PAIR_BINDERS = new Set(["let", "loop", "for", "doseq", "binding", "when-let", "if-let", "with-open"]);
const FN_HEADS = /^(fn\*?|defn-?|defmacro|defmethod)$/;
/** A route macro such as `(GET path request body...)`: the form after the path binds. */
const ROUTE_HEADS = /^[A-Z]+$/;

const mentions = (f: Form, name: string): boolean => {
  const stack = [f];
  while (stack.length > 0) {
    const x = stack.pop() as Form;
    if (x.t === "sym" && x.ns === undefined && x.name === name) return true;
    if ("items" in x) stack.push(...x.items);
  }
  return false;
};

const holds = (f: Form, at: number): boolean => f.s <= at && at < f.e;

/** The parameter vector of a `fn` or `def...` form that covers `at`: the first after its name, or its arity's first. */
function paramsOf(items: readonly Form[], head: string, at: number): Form | undefined {
  // `defmethod` has a name and a dispatch value first, which can be a vector; `fn` may have no name.
  let i = head === "defmethod" ? 3 : 1;
  for (; i < items.length; i++) {
    const x = items[i] as Form;
    if (x.t === "vec") return x;
    if (x.t === "list") {
      const arity = items.slice(i).find((a) => a.t === "list" && holds(a, at));
      return arity?.t === "list" && arity.items[0]?.t === "vec" ? arity.items[0] : undefined;
    }
  }
  return undefined;
}

/** The forms a `let`-like vector binds, those of a `:let` in `for` or `doseq` too. */
function boundPairs(v: Form): Form[] {
  if (v.t !== "vec") return [];
  return v.items.flatMap((x, i) => {
    if (i % 2 !== 0) return [];
    if (x.t !== "kw") return [x];
    const value = v.items[i + 1];
    return x.text === ":let" && value ? boundPairs(value) : [];
  });
}

/** Whether a form around `at` binds `name`: a parameter vector or a `let`. */
function shadowed(file: ClojureFile, name: string, at: number): boolean {
  let cur: Form | undefined;
  for (const f of file.nodes) if (holds(f, at)) cur = f;
  for (; cur; cur = file.parent.get(cur)) {
    if (cur.t !== "list") continue;
    const head = cur.items[0];
    if (head?.t !== "sym") continue;
    let bound: Form[] = [];
    if (PAIR_BINDERS.has(head.name)) bound = cur.items[1] ? boundPairs(cur.items[1]) : [];
    else if (FN_HEADS.test(head.name)) {
      const params = paramsOf(cur.items, head.name, at);
      bound = params ? [params] : [];
    } else if (ROUTE_HEADS.test(head.name)) bound = cur.items[2] ? [cur.items[2]] : [];
    if (bound.some((b) => mentions(b, name))) return true;
  }
  return false;
}

const clojureAdapter: LangAdapter = {
  available: () => true,
  snippets: (s) => [s],
  parse(source, session) {
    const file = readClojure(source);
    let consts: Map<string, string> | undefined;
    const candidates = (rule: CommonRecipeRule) => {
      const found = matchClojure(
        file,
        rule.rule as ClojureRule,
        rule.constraints as Record<string, ClojureConstraint> | undefined,
      );
      return {
        matches: found.matches.map((m) => ({
          ...clojureMatchOf(file, rule, m.form, m.bindings),
          needs: m.needs,
        })),
        ...(found.error ? { error: found.error } : {}),
      };
    };
    const constants = (): Map<string, string> => {
      const out = new Map<string, string>();
      // What a `(comment ...)` or a quote holds is not among the nodes.
      const live = new Set(file.nodes.map((f) => f.s));
      for (const d of file.facts.definitions) {
        const h = d.form.items[0];
        if (
          !live.has(d.form.s) ||
          d.role !== "def" ||
          !isSym(h) ||
          (h.name !== "def" && h.name !== "defonce")
        )
          continue;
        // `(def name "x")`, or with a docstring `(def name "doc" "x")`.
        if (d.form.items.length < 3 || d.form.items.length > 4) continue;
        const value = d.form.items.at(-1) as Form;
        const s = clojureString(file, value);
        if (s !== null) out.set(d.var, s);
      }
      return out;
    };
    return {
      candidates,
      match(rule) {
        const found = candidates(rule);
        const settled = settle(found.matches, session);
        const error = found.error ?? settled.failed.get(rule.id);
        return { matches: settled.matches, ...(error ? { error } : {}) };
      },
      constant(name, at) {
        consts ??= constants();
        const value = consts.get(name);
        return value === undefined || shadowed(file, name, at) ? undefined : value;
      },
      strings() {
        const out: SqlString[] = [];
        const add = (f: Form, parts: Template): void => {
          let text = "";
          const exprs: string[] = [];
          for (const part of parts) {
            if (typeof part === "string") text += part;
            else {
              exprs.push(part.expr);
              text += placeholder(exprs.length - 1);
            }
          }
          out.push({ start: f.s, line: file.lines.lineOf(f.s), text, exprs });
        };
        const joined = new Set<Form>();
        for (const f of file.nodes) {
          const concat = strCall(file, f);
          if (concat) {
            for (const x of itemsOf(f)) joined.add(x);
            add(f, concat);
            continue;
          }
          const s = joined.has(f) ? null : clojureString(file, f);
          if (s !== null) add(f, [s]);
        }
        return out;
      },
    };
  },
};

// ---------------------------------------------------------------------------------------------------------
// Files, rules and examples

const ADAPTERS: Record<CommonLanguage, LangAdapter> = {
  java: grammarAdapter(GRAMMARS.java),
  python: grammarAdapter(GRAMMARS.python),
  csharp: grammarAdapter(GRAMMARS.csharp),
  rust: grammarAdapter(GRAMMARS.rust),
  clojure: clojureAdapter,
};

/** The common-rule language of a file, or null. */
export function commonLanguageOf(path: string): CommonLanguage | null {
  if (CLOJURE_EXTENSIONS.some((x) => path.endsWith(x))) return CLOJURE_ID as CommonLanguage;
  const id = langIdByExtension(path);
  return (COMMON_LANGUAGES as readonly string[]).includes(id) ? (id as CommonLanguage) : null;
}

/** The common rules that apply to a file: its language, its workspace passes `when`, and `files` match. */
export function commonRulesFor(
  recipe: Recipe,
  ws: WorkspaceRecord,
  path: string,
  workspaces: readonly WorkspaceRecord[] = [ws],
): CommonRecipeRule[] {
  const lang = commonLanguageOf(path);
  // A handler or a table in a test is not one of the repository's: the adapter framework's own filter knows only the
  // TypeScript and Go names of a test file.
  if (!lang || isTestFile(path)) return [];
  return recipe.rules.filter(isCommonRule).filter((r) => {
    if (r.language !== lang || !whenApplies(r.when, ws, workspaces)) return false;
    return !r.files || picomatch.isMatch(path, r.files, { dot: true });
  });
}

/** One run's regex worker for Clojure constraints; `runner` is the run's, when it has one already. Close it after. */
export const regexSession = (runner: RegexRunner = new RegexRunner()): RegexSession => ({
  runner,
  seen: new Map(),
});

/** A file that breaks a reader or a walker costs that file only, never the run. */
function guarded(path: string, parsed: ParsedCommon): ParsedCommon {
  const safe = <T>(run: () => T, empty: T): T => {
    try {
      return run();
    } catch (err) {
      process.stderr.write(`CodePlumb: recipe skipped ${path}: ${(err as Error).message}\n`);
      return empty;
    }
  };
  return {
    match: (rule) => safe(() => parsed.match(rule), { matches: [] }),
    candidates: (rule) => safe(() => parsed.candidates(rule), { matches: [] }),
    strings: () => safe(() => parsed.strings(), []),
    constant: (name, at) => safe(() => parsed.constant(name, at), undefined),
  };
}

/** Parses a file for matching; null when its grammar is missing or it does not parse. */
export function parseCommon(path: string, source: string, session: RegexSession): ParsedCommon | null {
  const lang = commonLanguageOf(path);
  if (!lang || !ADAPTERS[lang].available()) return null;
  try {
    return guarded(path, ADAPTERS[lang].parse(source, session));
  } catch {
    return null;
  }
}

/** What the common passes keep for a file: the parsed file and the matches of the rules that apply to it. */
export interface CommonFacts {
  lang: "common";
  file: AdapterFileContext;
  parsed: ParsedCommon;
  matches: CommonMatch[];
}

export const isCommonFacts = (f: unknown): f is CommonFacts =>
  typeof f === "object" && f !== null && (f as { lang?: unknown }).lang === "common";

/** Matches whose regex constraints are still to test are settled once this many wait, so memory stays bounded. */
export const SETTLE_AT = 5_000;
/** The answer for a longer text is not kept past the batch it was tested in: the cache would hold whole forms. */
const CACHED_KEY_MAX = 256;

/**
 * Collects matches and tests their regex constraints in batches: `add` takes the matches of one file (in one array, so
 * a batch is as few worker jobs as it can be), `flush` tests what waits. A failed match is dropped at once; one that
 * passed is handed to `keep` in the order it was added. `failed` names the rules whose regex could not run.
 */
export function constraintQueue<
  G,
  T extends { rule: { id: string }; needs?: readonly RegexNeed[] | undefined },
>(session: RegexSession, keep: (group: G, matches: T[]) => void, observe?: (pending: number) => void) {
  let waiting: { group: G; matches: T[] }[] = [];
  let pending = 0;
  const failed = new Map<string, string>();
  const flush = (): void => {
    if (waiting.length === 0) return;
    observe?.(pending);
    const settled = settle(
      waiting.flatMap((w) => w.matches),
      session,
    );
    for (const [id, error] of settled.failed) failed.set(id, error);
    const passed = new Set(settled.matches);
    for (const w of waiting) {
      const kept = w.matches.filter((m) => passed.has(m));
      // What the constraints were tested on is not needed again.
      for (const m of kept) m.needs = undefined;
      keep(w.group, kept);
    }
    for (const key of session.seen.keys()) if (key.length > CACHED_KEY_MAX) session.seen.delete(key);
    waiting = [];
    pending = 0;
  };
  return {
    failed,
    add(group: G, matches: T[]): void {
      waiting.push({ group, matches });
      pending += matches.reduce((n, m) => n + (m.needs?.length ? 1 : 0), 0);
      if (pending >= SETTLE_AT) flush();
    },
    flush,
  };
}

/**
 * Runs the common rules over the files. A file no rule applies to is parsed only when `sql-text` reads it. The regex
 * constraints are tested a batch of files at a time, under the run's budget. A rule that cannot run is skipped with one
 * stderr line (never stdout: hooks print JSON there). `observe` sees how many matches waited for each batch.
 */
export function matchCommonFiles(
  recipe: Recipe,
  files: readonly AdapterFileContext[],
  runner: RegexRunner,
  observe?: (pending: number) => void,
): { file: AdapterFileContext; facts: CommonFacts | undefined }[] {
  const session = regexSession(runner);
  const broken = new Map<string, string>();
  const queue = constraintQueue<CommonFacts, CommonMatch>(
    session,
    (facts, matches) => {
      facts.matches = matches;
    },
    observe,
  );
  const read = files.map((file) => {
    const rules = commonRulesFor(recipe, file.ws, file.path, file.workspaces);
    const sql = !isTestFile(file.path) && sqlApplies(recipe, file.path, file.source);
    const parsed = rules.length > 0 || sql ? parseCommon(file.path, file.source, session) : null;
    if (!parsed) return { file, facts: undefined };
    const facts: CommonFacts = { lang: "common", file, parsed, matches: [] };
    const matches: CommonMatch[] = [];
    for (const rule of rules) {
      if (broken.has(rule.id) || queue.failed.has(rule.id)) continue;
      const found = parsed.candidates(rule);
      if (found.error) broken.set(rule.id, found.error);
      for (const m of found.matches) matches.push(m);
    }
    queue.add(facts, matches);
    return { file, facts };
  });
  queue.flush();
  for (const [id, error] of queue.failed) broken.set(id, error);
  for (const r of read) {
    if (r.facts) r.facts.matches = r.facts.matches.filter((m) => !broken.has(m.rule.id));
  }
  for (const [id, error] of broken) process.stderr.write(`CodePlumb: recipe rule ${id} skipped: ${error}\n`);
  return read;
}

/** Checks a rule's examples: each `match` snippet gives at least one match, each `noMatch` snippet none. */
export function runCommonExamples(rule: CommonRecipeRule): ExampleResult {
  const res: ExampleResult = { passed: 0, failed: [] };
  const adapter = ADAPTERS[rule.language];
  const session = regexSession();
  const count = (snippet: string): number => {
    if (!adapter.available()) {
      res.error ??= `the ${rule.language} grammar is not available on this platform`;
      return 0;
    }
    let best = 0;
    for (const source of adapter.snippets(snippet)) {
      try {
        const found = adapter.parse(source, session).match(rule);
        if (found.error) res.error ??= found.error;
        best = Math.max(best, found.matches.length);
      } catch {
        // a wrapping that does not parse
      }
    }
    return best;
  };
  try {
    for (const s of rule.examples.match) {
      if (count(s) > 0) res.passed++;
      else res.failed.push(`match: no match in ${JSON.stringify(s)}`);
    }
    for (const s of rule.examples.noMatch) {
      if (count(s) === 0) res.passed++;
      else res.failed.push(`noMatch: matched ${JSON.stringify(s)}`);
    }
  } finally {
    session.runner.close();
  }
  return res;
}
