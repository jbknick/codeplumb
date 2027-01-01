import { parse, type SgNode } from "@ast-grep/napi";
import picomatch from "picomatch";
import type { AdapterFileContext } from "../adapters/framework.js";
import { grammarAvailable } from "../lang/engine/grammar.js";
import { goPack } from "../lang/packs/index.js";
import type { WorkspaceRecord } from "../types.js";
import { type ExampleResult, findRule, whenApplies } from "./engine.js";
import type { LoadedRecipe } from "./load.js";
import { mayMatch } from "./required-words.js";
import { type GoRecipeRule, isGoRule, type Recipe } from "./schema.js";

/**
 * Go rules (spec section 5): ast-grep rules run on the tree-sitter Go grammar the indexer parses `.go` files with
 * (`lang/packs/go.ts`, no Go toolchain). This file holds what the Go passes share: matching a file, the examples of a rule,
 * and reading Go syntax (string values, constants, type names). No router, ORM or driver name appears here.
 */

export interface GoRuleMatch {
  rule: GoRecipeRule;
  node: SgNode;
}

/** What `extract` keeps for a Go file: its tree and the matches of the Go rules that apply to it. */
export interface GoFacts {
  lang: "go";
  file: AdapterFileContext;
  root: SgNode;
  matches: GoRuleMatch[];
}

export const isGoFacts = (f: unknown): f is GoFacts =>
  typeof f === "object" && f !== null && (f as { lang?: unknown }).lang === "go";

export const isGoPath = (path: string): boolean => path.endsWith(".go");

const roots = new WeakMap<AdapterFileContext, SgNode | null>();

/** The ast-grep root of a Go file (parsed once per file context); null when the grammar is missing or it does not parse. */
export function goRootOf(file: AdapterFileContext): SgNode | null {
  if (!roots.has(file)) {
    try {
      roots.set(file, grammarAvailable(goPack) ? parse("go" as never, file.source).root() : null);
    } catch {
      roots.set(file, null);
    }
  }
  return roots.get(file) ?? null;
}

/** The Go rules that apply to a file: its workspace passes the rule's `when` and `files` match. */
export function goRulesFor(
  recipe: Recipe,
  ws: WorkspaceRecord,
  path: string,
  workspaces: readonly WorkspaceRecord[] = [ws],
): GoRecipeRule[] {
  if (!isGoPath(path)) return [];
  return recipe.rules.filter(isGoRule).filter((r) => {
    if (!whenApplies(r.when, ws, workspaces)) return false;
    return goRuleCovers(r, path);
  });
}

/** Whether a Go rule's `files` globs (default every file) cover a path. */
export const goRuleCovers = (rule: GoRecipeRule, path: string): boolean =>
  !rule.files || picomatch.isMatch(path, rule.files, { dot: true });

export function matchGoFile(file: AdapterFileContext, recipe: LoadedRecipe | null): GoFacts | undefined {
  if (!recipe?.recipe) return undefined;
  const rules = goRulesFor(recipe.recipe, file.ws, file.path, file.workspaces).filter((r) =>
    mayMatch(r, file.source),
  );
  if (rules.length === 0) return undefined;
  const root = goRootOf(file);
  if (!root) return undefined;
  const matches: GoRuleMatch[] = [];
  for (const rule of rules) for (const node of findRule(rule, root).nodes) matches.push({ rule, node });
  return matches.length > 0 ? { lang: "go", file, root, matches } : undefined;
}

/**
 * A snippet of a Go example as a file: a snippet that starts with a declaration keyword is a file body, anything else
 * is a list of statements and goes inside a function.
 */
export function wrapGoSnippet(snippet: string): string {
  if (/^\s*package\s/.test(snippet)) return snippet;
  if (/^\s*(?:func|type|var|const|import)\b/.test(snippet)) return `package p\n${snippet}`;
  return `package p\nfunc _() {\n${snippet}\n}\n`;
}

/** Checks a Go rule's examples: each `match` snippet gives at least one match, each `noMatch` snippet none. */
export function runGoExamples(rule: GoRecipeRule): ExampleResult {
  const res: ExampleResult = { passed: 0, failed: [] };
  const count = (snippet: string): number => {
    if (!grammarAvailable(goPack)) {
      res.error ??= "the Go grammar is not available on this platform";
      return 0;
    }
    try {
      const r = findRule(rule, parse("go" as never, wrapGoSnippet(snippet)).root());
      if (r.error) res.error ??= r.error;
      return r.nodes.length;
    } catch {
      return 0;
    }
  };
  for (const s of rule.examples.match) {
    if (count(s) > 0) res.passed++;
    else res.failed.push(`match: no match in ${JSON.stringify(s)}`);
  }
  for (const s of rule.examples.noMatch) {
    if (count(s) === 0) res.passed++;
    else res.failed.push(`noMatch: matched ${JSON.stringify(s)}`);
  }
  return res;
}

// ---------------------------------------------------------------------------------------------------------
// Syntax

export const kindOf = (n: SgNode): string => String(n.kind());
export const rangeKey = (n: SgNode): string => {
  const r = n.range();
  return `${r.start.index}:${r.end.index}`;
};
export const named = (n: SgNode): SgNode[] =>
  n.children().filter((c) => c.isNamed() && kindOf(c) !== "comment");

export function unparen(n: SgNode): SgNode {
  let x = n;
  while (kindOf(x) === "parenthesized_expression") {
    const k = named(x)[0];
    if (!k) break;
    x = k;
  }
  return x;
}

const STRING_KINDS = new Set(["interpreted_string_literal", "raw_string_literal"]);
export const isStringLiteral = (n: SgNode): boolean => STRING_KINDS.has(kindOf(n));

/** The value of a Go string literal: interpreted (`"..."`, escapes read) or raw (`` `...` ``). Null for text that is not valid UTF-8 once its escapes are read. */
export function goStringValue(n: SgNode): string | null {
  const t = n.text();
  if (kindOf(n) === "raw_string_literal") return t.slice(1, -1).replace(/\r/g, "");
  if (kindOf(n) !== "interpreted_string_literal") return null;
  try {
    return JSON.parse(t) as string;
  } catch {
    return decodeGoEscapes(t.slice(1, -1));
  }
}

const SIMPLE_ESCAPES: Record<string, number> = {
  a: 7,
  b: 8,
  f: 12,
  n: 10,
  r: 13,
  t: 9,
  v: 11,
  "\\": 92,
  '"': 34,
  "'": 39,
};

/** The bytes of an interpreted Go string body, escapes (`\x`, octal, `\u`, `\U`, `\n`...) read; null when they are not UTF-8. */
function decodeGoEscapes(body: string): string | null {
  const bytes: number[] = [];
  const enc = new TextEncoder();
  let i = 0;
  while (i < body.length) {
    const c = body[i] as string;
    if (c !== "\\") {
      const cp = body.codePointAt(i) as number;
      const ch = String.fromCodePoint(cp);
      for (const b of enc.encode(ch)) bytes.push(b);
      i += ch.length;
      continue;
    }
    const e = body[i + 1] ?? "";
    const simple = SIMPLE_ESCAPES[e];
    const take = (len: number, radix: number, digits: RegExp): number | null => {
      const h = body.slice(i + 2, i + 2 + len);
      return h.length === len && digits.test(h) ? Number.parseInt(h, radix) : null;
    };
    if (simple !== undefined) {
      bytes.push(simple);
      i += 2;
    } else if (e === "x") {
      const v = take(2, 16, /^[0-9a-fA-F]{2}$/);
      if (v === null) return null;
      bytes.push(v);
      i += 4;
    } else if (e >= "0" && e <= "7") {
      const h = body.slice(i + 1, i + 4);
      if (!/^[0-7]{3}$/.test(h) || Number.parseInt(h, 8) > 255) return null;
      bytes.push(Number.parseInt(h, 8));
      i += 4;
    } else if (e === "u" || e === "U") {
      const len = e === "u" ? 4 : 8;
      const v = take(len, 16, /^[0-9a-fA-F]+$/);
      if (v === null || v > 0x10ffff || (v >= 0xd800 && v <= 0xdfff)) return null;
      for (const b of enc.encode(String.fromCodePoint(v))) bytes.push(b);
      i += 2 + len;
    } else return null;
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(Uint8Array.from(bytes));
  } catch {
    return null;
  }
}

/** `+` operands of a (nested) concatenation, left to right; the node itself when it is not one. */
export function concatOperands(n: SgNode): SgNode[] {
  const x = unparen(n);
  if (kindOf(x) === "binary_expression" && x.field("operator")?.text() === "+") {
    const l = x.field("left");
    const r = x.field("right");
    if (l && r) return [...concatOperands(l), ...concatOperands(r)];
  }
  return [x];
}

/** Specs of the `const` and `var` declarations at the top level of a file: name to the node of its value. */
export function topLevelValues(root: SgNode): Map<string, SgNode> {
  const out = new Map<string, SgNode>();
  const specs = (n: SgNode): void => {
    for (const c of named(n)) {
      const k = kindOf(c);
      if (k === "const_spec" || k === "var_spec") {
        const names = c.fieldChildren("name").filter((x) => kindOf(x) === "identifier");
        const values = c.field("value") ? named(c.field("value") as SgNode) : [];
        names.forEach((id, i) => {
          const v = values[i];
          if (v) out.set(id.text(), v);
        });
      } else if (k.endsWith("_list")) specs(c);
    }
  };
  for (const d of named(root)) {
    const k = kindOf(d);
    if (k === "const_declaration" || k === "var_declaration") specs(d);
  }
  return out;
}

/** The `const` declarations at the top level of a file: name to the node of its value (a `var` can be set at run time, so it is not here). */
export function topLevelConsts(root: SgNode): Map<string, SgNode> {
  const out = new Map<string, SgNode>();
  // The values of the last spec of a declaration, when each is a plain string literal: a spec with no value repeats them.
  let prev: SgNode[] | null = null;
  const specs = (n: SgNode): void => {
    for (const c of named(n)) {
      if (kindOf(c) === "const_spec") {
        const names = c.fieldChildren("name").filter((x) => kindOf(x) === "identifier");
        const own = c.field("value") ? named(c.field("value") as SgNode) : [];
        // `const ( X = "/a"; Y )`: Y has the expression of X. Only a plain string literal is repeated (no `iota`).
        const repeat = own.length === 0 && !c.field("type") && prev !== null;
        const values: SgNode[] = repeat ? (prev as SgNode[]) : own;
        if (!repeat) prev = own.length > 0 && own.every((v) => isStringLiteral(v)) ? own : null;
        names.forEach((id, i) => {
          const v = values[i];
          if (v) out.set(id.text(), v);
        });
      } else if (kindOf(c).endsWith("_list")) specs(c);
    }
  };
  for (const d of named(root))
    if (kindOf(d) === "const_declaration") {
      prev = null;
      specs(d);
    }
  return out;
}

/** The name a type expression stands for (`*User`, `[]User`, `pkg.User`, `User{}`, `&User{}`); null for anything else. */
export function goTypeName(n: SgNode | null | undefined, depth = 0): string | null {
  if (!n || depth > 6) return null;
  const x = unparen(n);
  switch (kindOf(x)) {
    case "type_identifier":
      return x.text();
    case "qualified_type":
      return x.field("name")?.text() ?? null;
    case "pointer_type":
    case "slice_type":
    case "array_type":
    case "parenthesized_type": {
      const inner = x.field("element") ?? named(x)[0];
      return goTypeName(inner, depth + 1);
    }
    case "generic_type":
      return goTypeName(x.field("type"), depth + 1);
    case "composite_literal":
      return goTypeName(x.field("type"), depth + 1);
    case "unary_expression":
      return x.field("operator")?.text() === "&" ? goTypeName(x.field("operand"), depth + 1) : null;
    default:
      return null;
  }
}

/** The statements of a block, also when the grammar wraps them in a statement list. */
export function statementsOf(block: SgNode): SgNode[] {
  const out: SgNode[] = [];
  for (const c of named(block)) {
    if (kindOf(c) === "statement_list") out.push(...named(c));
    else out.push(c);
  }
  return out;
}

export interface GoDecl {
  /** The identifier that declares the name. */
  ident: SgNode;
  /** The value assigned in the declaration, when there is one and it lines up with the name. */
  value: SgNode | null;
  /** A parameter of the function (or function literal) it belongs to. */
  param?: { fn: SgNode; index: number };
}

const FN_KINDS = new Set(["function_declaration", "method_declaration", "func_literal"]);
export const isGoFunction = (n: SgNode): boolean => FN_KINDS.has(kindOf(n));

/** Parameter identifiers of a function, in order (`a, b T` gives two). The receiver of a method is not one. */
export function goParams(fn: SgNode): SgNode[] {
  const list = fn.field("parameters");
  if (!list) return [];
  const out: SgNode[] = [];
  for (const p of named(list)) {
    if (kindOf(p) !== "parameter_declaration" && kindOf(p) !== "variadic_parameter_declaration") continue;
    const names = p.fieldChildren("name").filter((x) => kindOf(x) === "identifier");
    if (names.length === 0) out.push(p);
    else out.push(...names);
  }
  return out;
}

/** The declarations a statement makes (`x :=`, `var x`) of `name`, or of every name when `name` is omitted. */
function declsInStatement(st: SgNode, name?: string): GoDecl[] {
  const out: GoDecl[] = [];
  const k = kindOf(st);
  if (k === "short_var_declaration") {
    const left = st.field("left");
    const right = st.field("right");
    const ids = left ? named(left) : [];
    const values = right ? named(right) : [];
    ids.forEach((id, i) => {
      if (kindOf(id) === "identifier" && (name === undefined || id.text() === name))
        out.push({ ident: id, value: ids.length === values.length ? (values[i] ?? null) : null });
    });
  } else if (k === "var_declaration") {
    const walk = (n: SgNode): void => {
      for (const c of named(n)) {
        if (kindOf(c) === "var_spec") {
          const ids = c.fieldChildren("name").filter((x) => kindOf(x) === "identifier");
          const v = c.field("value");
          const values = v ? named(v) : [];
          ids.forEach((id, i) => {
            if (name === undefined || id.text() === name)
              out.push({ ident: id, value: ids.length === values.length ? (values[i] ?? null) : null });
          });
        } else if (kindOf(c).endsWith("_list")) walk(c);
      }
    };
    walk(st);
  }
  return out;
}

interface BlockEntry {
  end: number;
  decl: GoDecl;
}

/**
 * The declarations of the blocks (and files) of one run, indexed once: name to its declarations in statement order. A
 * lookup with an index is a binary search; without one `findGoDecl` walks the statements, as before.
 */
export class GoDeclIndex {
  private readonly blocks = new Map<string, Map<string, BlockEntry[]>>();

  of(block: SgNode, fileKey: string): Map<string, BlockEntry[]> {
    const key = `${fileKey}\0${rangeKey(block)}\0${kindOf(block)}`;
    let m = this.blocks.get(key);
    if (!m) {
      m = new Map();
      for (const st of statementsOf(block)) {
        const end = st.range().end.index;
        for (const decl of declsInStatement(st)) {
          const name = decl.ident.text();
          const list = m.get(name);
          if (list) list.push({ end, decl });
          else m.set(name, [{ end, decl }]);
        }
      }
      this.blocks.set(key, m);
    }
    return m;
  }
}

/**
 * The declaration a name used at `use` refers to: the nearest parameter of the functions around it, or the nearest
 * `x :=` / `var x` before it in the blocks around it, or a package-level `var` of the file. Syntax only, one file.
 * With `index` (and the `fileKey` of the file) the declarations of a block come from the index, with the same result.
 */
export function findGoDecl(use: SgNode, name: string, index?: GoDeclIndex, fileKey = ""): GoDecl | null {
  const at = use.range().start.index;
  for (let a = use.parent(); a; a = a.parent()) {
    const k = kindOf(a);
    if (k === "block" || k === "source_file") {
      let best: GoDecl | null = null;
      if (index) {
        const list = index.of(a, fileKey).get(name);
        if (list) {
          if (k === "source_file") best = (list[list.length - 1] as BlockEntry).decl;
          else {
            // The last declaration of a statement that ends at or before the use.
            let lo = 0;
            let hi = list.length;
            while (lo < hi) {
              const mid = (lo + hi) >> 1;
              if ((list[mid] as BlockEntry).end <= at) lo = mid + 1;
              else hi = mid;
            }
            if (lo > 0) best = (list[lo - 1] as BlockEntry).decl;
          }
        }
      } else {
        for (const st of statementsOf(a)) {
          const pos = st.range().start.index;
          // Package-level declarations are visible everywhere in the file; local ones from their end.
          if (k === "block" && st.range().end.index > at) {
            if (pos >= at) break;
            continue;
          }
          for (const d of declsInStatement(st, name)) best = d;
        }
      }
      if (best) return best;
    }
    if (isGoFunction(a)) {
      const ps = goParams(a);
      const index = ps.findIndex((p) => p.text() === name);
      if (index >= 0) return { ident: ps[index] as SgNode, value: null, param: { fn: a, index } };
    }
  }
  return null;
}

/**
 * Every name a function declares anywhere in it, at any depth (a `:=`, a `var` or `const`, a range clause, a type switch
 * binding, a select receive, a parameter, a result, a receiver, and the same inside its function literals). One walk;
 * the caller caches it per function.
 */
export function namesDeclaredIn(fn: SgNode): Set<string> {
  const out = new Set<string>();
  const add = (n: SgNode | null | undefined): void => {
    if (!n) return;
    if (kindOf(n) === "identifier") out.add(n.text());
    else for (const c of named(n)) if (kindOf(c) === "identifier") out.add(c.text());
  };
  const kinds = [
    "short_var_declaration",
    "var_spec",
    "const_spec",
    "range_clause",
    "type_switch_statement",
    "receive_statement",
    "parameter_declaration",
    "variadic_parameter_declaration",
  ];
  for (const n of [fn, ...fn.findAll({ rule: { any: kinds.map((kind) => ({ kind })) } })]) {
    switch (kindOf(n)) {
      case "short_var_declaration":
      case "range_clause":
      case "receive_statement":
        add(n.field("left"));
        break;
      case "type_switch_statement":
        add(n.field("alias"));
        break;
      case "var_spec":
      case "const_spec":
      case "parameter_declaration":
      case "variadic_parameter_declaration":
        for (const id of n.fieldChildren("name")) add(id);
        break;
      default:
    }
  }
  return out;
}

/** Functions and methods declared by `name` (a function name, or a method name without its type) in a file. */
export function declsNamed(root: SgNode, name: string): SgNode[] {
  return named(root).filter(
    (d) =>
      (kindOf(d) === "function_declaration" || kindOf(d) === "method_declaration") &&
      d.field("name")?.text() === name,
  );
}

/** The expressions a function returns, outside the function literals inside it. */
export function returnedExpressions(fn: SgNode): SgNode[] {
  const body = fn.field("body");
  if (!body) return [];
  const out: SgNode[] = [];
  for (const r of body.findAll({ rule: { kind: "return_statement" } })) {
    let inner = false;
    for (let a = r.parent(); a && a !== fn; a = a.parent()) {
      if (kindOf(a) === "func_literal") {
        inner = true;
        break;
      }
    }
    if (inner) continue;
    const list = named(r)[0];
    const first = list ? (kindOf(list) === "expression_list" ? named(list)[0] : list) : undefined;
    if (first) out.push(first);
  }
  return out;
}
