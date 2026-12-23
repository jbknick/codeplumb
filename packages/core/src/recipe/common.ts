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
  type RegexSession,
  readClojure,
  textOf,
} from "./clojure-match.js";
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
  strings(): SqlString[];
  /** String constants of the file: name to value. */
  constants(): Map<string, string>;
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
  const m = /^([$@]+)("+)([\s\S]*)\2$/.exec(text);
  if (!m) return null;
  const verbatim = (m[1] as string).includes("@") || (m[2] as string).length >= 3;
  return interpolate(m[3] as string, verbatim ? (s) => s.replaceAll('""', '"') : decodeEscapes);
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
  attached(n: SgNode): SgNode | null;
  wraps(snippet: string): string[];
  concat: string;
  /** The node kinds that bind a name to a value. */
  constantKinds: string[];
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
  },
  csharp: {
    pack: csharpPack,
    string: csharpString,
    attached: (n) => holder(n, CSHARP_ATTRIBUTES)?.parent() ?? null,
    wraps: (s) => [s, `class _C {\n${s}\n}`, `class _C {\nvoid _M() {\n${s}\n}\n}`],
    concat: "binary_expression",
    constantKinds: ["variable_declarator"],
  },
  rust: {
    pack: rustPack,
    string: rustString,
    attached: (n) => {
      const item = holder(n, RUST_ATTRIBUTES);
      const around = item?.parent();
      if (!item || !around) return null;
      // The attributed item is the next sibling that is not itself an attribute.
      const siblings = named(around);
      let i = siblings.findIndex((c) => sameRange(c, item));
      if (i < 0) return null;
      while (siblings[i] && kindOf(siblings[i] as SgNode) === "attribute_item") i++;
      return siblings[i] ?? null;
    },
    wraps: (s) => [s, `fn _f() {\n${s}\n}`, `impl _S {\n${s}\n}`],
    concat: "binary_expression",
    constantKinds: ["const_item", "static_item"],
  },
};

const rootParsers = (g: Grammar, source: string): SgNode => parseTree(g.pack, source) as unknown as SgNode;

/** `+` operands of a (nested) concatenation, left to right. */
function operands(g: Grammar, n: SgNode, depth = 0): SgNode[] {
  if (kindOf(n) === "parenthesized_expression") {
    const inner = named(n)[0];
    if (inner && depth < 64) return operands(g, inner, depth + 1);
  }
  if (kindOf(n) === g.concat && n.field("operator")?.text() === "+" && depth < 64) {
    const l = n.field("left");
    const r = n.field("right");
    if (l && r) return [...operands(g, l, depth + 1), ...operands(g, r, depth + 1)];
  }
  return [n];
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

function grammarMatch(g: Grammar, rule: CommonRecipeRule, node: SgNode): CommonMatch {
  const r = node.range();
  const attached = g.attached(node);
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

function grammarAdapter(g: Grammar): LangAdapter {
  return {
    available: () => grammarAvailable(g.pack),
    snippets: (s) => g.wraps(s),
    parse(source) {
      const root = rootParsers(g, source);
      return {
        match(rule) {
          const found = findRule(rule as { rule: Record<string, unknown>; constraints?: never }, root);
          return {
            matches: found.nodes.map((n) => grammarMatch(g, rule, n)),
            ...(found.error ? { error: found.error } : {}),
          };
        },
        strings() {
          const out: SqlString[] = [];
          const seen = new Set<string>();
          const visit = (n: SgNode): void => {
            const parts = partsOf(g, n);
            if (!parts) {
              for (const c of named(n)) visit(c);
              return;
            }
            // The outermost `+` chain around the literal is one text.
            let top = n;
            for (let p = n.parent(); p; p = p.parent()) {
              const chain = kindOf(p) === g.concat && p.field("operator")?.text() === "+";
              if (!chain && kindOf(p) !== "parenthesized_expression") break;
              top = p;
            }
            const range = top.range();
            const key = `${range.start.index}:${range.end.index}`;
            if (seen.has(key)) return;
            seen.add(key);
            let text = "";
            const exprs: string[] = [];
            for (const part of templateOf(g, top) ?? []) {
              if (typeof part === "string") text += part;
              else {
                exprs.push(part.expr);
                text += placeholder(exprs.length - 1);
              }
            }
            out.push({ start: range.start.index, line: range.start.line + 1, text, exprs });
          };
          visit(root);
          return out;
        },
        constants() {
          const values = new Map<string, string | null>();
          for (const n of root.findAll({ rule: { any: g.constantKinds.map((kind) => ({ kind })) } })) {
            const name = n.field("name") ?? n.field("left");
            const value =
              n.field("value") ?? n.field("right") ?? (named(n).length > 1 ? named(n).at(-1) : null);
            if (!name || !value || !NAME.test(name.text())) continue;
            const s = plainValue(partsOf(g, value));
            const prev = values.get(name.text());
            // A name given two different values is not a constant.
            values.set(name.text(), prev !== undefined && prev !== s ? null : s);
          }
          return new Map([...values].filter((e): e is [string, string] => e[1] !== null));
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

const clojureAdapter: LangAdapter = {
  available: () => true,
  snippets: (s) => [s],
  parse(source, session) {
    const file = readClojure(source);
    return {
      match(rule) {
        const found = matchClojure(
          file,
          rule.rule as ClojureRule,
          rule.constraints as Record<string, ClojureConstraint> | undefined,
          session,
        );
        return {
          matches: found.matches.map((m) => clojureMatchOf(file, rule, m.form, m.bindings)),
          ...(found.error ? { error: found.error } : {}),
        };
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
      constants() {
        const out = new Map<string, string>();
        for (const d of file.facts.definitions) {
          const h = d.form.items[0];
          if (d.role !== "def" || !isSym(h) || (h.name !== "def" && h.name !== "defonce")) continue;
          // `(def name "x")`, or with a docstring `(def name "doc" "x")`.
          if (d.form.items.length < 3 || d.form.items.length > 4) continue;
          const value = d.form.items.at(-1) as Form;
          const s = clojureString(file, value);
          if (s !== null) out.set(d.var, s);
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

/** One run's regex worker for Clojure constraints. Close it when the run is over. */
export const regexSession = (): RegexSession => ({
  // The run budget is wide because one run tests many short texts; one job still has the usual budget.
  runner: new RegexRunner(undefined, 10_000),
  seen: new Map(),
});

/** Parses a file for matching; null when its grammar is missing or it does not parse. */
export function parseCommon(path: string, source: string, session: RegexSession): ParsedCommon | null {
  const lang = commonLanguageOf(path);
  if (!lang || !ADAPTERS[lang].available()) return null;
  try {
    return ADAPTERS[lang].parse(source, session);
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

/**
 * Runs the common rules over the files, in one regex session. A rule that cannot run is skipped for the rest of the
 * run with one stderr line (never stdout: hooks print JSON there).
 */
export function matchCommonFiles(
  recipe: Recipe,
  files: readonly AdapterFileContext[],
): { file: AdapterFileContext; facts: CommonFacts | undefined }[] {
  const session = regexSession();
  const broken = new Set<string>();
  try {
    return files.map((file) => {
      if (isTestFile(file.path)) return { file, facts: undefined };
      const rules = commonRulesFor(recipe, file.ws, file.path, file.workspaces);
      // Without rules a file is still parsed when SQL text reads its strings.
      const parsed = parseCommon(file.path, file.source, session);
      if (!parsed) return { file, facts: undefined };
      const matches: CommonMatch[] = [];
      for (const rule of rules) {
        if (broken.has(rule.id)) continue;
        const found = parsed.match(rule);
        if (found.error) {
          broken.add(rule.id);
          process.stderr.write(`CodePlumb: recipe rule ${rule.id} skipped: ${found.error}\n`);
        }
        matches.push(...found.matches);
      }
      return { file, facts: { lang: "common" as const, file, parsed, matches } };
    });
  } finally {
    session.runner.close();
  }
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
