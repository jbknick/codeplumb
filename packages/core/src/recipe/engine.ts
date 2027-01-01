import { Lang, parse, type SgNode } from "@ast-grep/napi";
import picomatch from "picomatch";
import {
  type AdapterFileContext,
  type AdapterNode,
  type AdapterOutput,
  cmp,
  enclosingSymbol,
  hasDependency,
  IdAllocator,
  methodsOfConst,
  nameHome,
  spanOf,
  stringValue,
  symbolForName,
} from "../adapters/framework.js";
import { type BaseLead, pathLead } from "../adapters/requestBase.js";
import {
  endpointId,
  fileIdOfSymId,
  routeId as makeRouteId,
  nameOfSymId,
  symKey,
  workspaceNameOfId,
} from "../ids.js";
import { isJsPath } from "../lang/typescript/dialect.js";
import { isNode, type Node, nodeArray } from "../parse/ast.js";
import type { ParsedFile } from "../parse/index.js";
import type { EdgeRecord, WorkspaceRecord } from "../types.js";
import { CompletedBudget, RegexRunner } from "./helpers/bounded-regex.js";
import { boundNames, callReturnKey, type ModelLike, patternBindings } from "./helpers/call-return.js";
import {
  isEnvConstant,
  makeReader,
  type PathContext,
  type PathExpr,
  pathContext,
  pathOf,
  pathsOf,
} from "./helpers/const-strings.js";
import {
  composeFileRoutes,
  nextEndpointPath,
  ROUTE_ROOT_ID,
  type RouteFact,
  readOptions,
} from "./helpers/fs-routes.js";
import { requestPath } from "./helpers/leading-base.js";
import {
  type AppDecl,
  composeMountGraph,
  type MiddlewareSite,
  type Mount,
  type Registration,
} from "./helpers/mount-graph.js";
import { flowLinks, type ScopeParam, scopeParamOf } from "./helpers/param-flow.js";
import { ReceiverCheck, rejectedCounts } from "./helpers/receiver-check.js";
import { ReceiverDecls } from "./helpers/receiver-decl.js";
import {
  enclosingParameter,
  functionName,
  importedKey,
  isFunctionNode,
  parameterKey,
  parameterNames,
  parametersOf,
} from "./helpers/resolve-names.js";
import { handlerLabel, isFnNode, parseExpr } from "./helpers/snippet.js";
import { runFailure, type TextRun } from "./helpers/text-rules.js";
import type { LoadedRecipe } from "./load.js";
import { mayMatch } from "./required-words.js";
import { isTsRule, type Recipe, type RecipeRule } from "./schema.js";
import type { TimedOutRule } from "./timed-out.js";

/**
 * The recipe engine (spec section 5). Rules are ast-grep rules, passed to `findAll` unchanged; each match is turned
 * into an emit (a router, a mount, an endpoint, a middleware, a route) and the generic helpers compose the emits into
 * full paths across files. Output is sorted and depends only on the recipe and the tree.
 */

// ---------------------------------------------------------------------------------------------------------
// Matching

const roots = new WeakMap<AdapterFileContext, SgNode | null>();

export const astLang = (path: string): Lang =>
  path.endsWith("x") || isJsPath(path) ? Lang.Tsx : Lang.TypeScript; // JavaScript (JSX allowed in `.js`) parses as TSX

/** The ast-grep root of a file (parsed once per file context); null when it does not parse. */
export function rootOf(file: AdapterFileContext): SgNode | null {
  if (!roots.has(file)) {
    try {
      roots.set(file, parse(astLang(file.path), file.source).root());
    } catch {
      roots.set(file, null);
    }
  }
  return roots.get(file) ?? null;
}

export interface RuleMatch {
  rule: RecipeRule;
  node: SgNode;
}

/**
 * A workspace passes a rule's `when`: it declares one of the dependencies, or (`viaWorkspaces`) depends on a
 * workspace of the repository that does.
 */
export function whenApplies(
  when: RecipeRule["when"],
  ws: WorkspaceRecord,
  workspaces: readonly WorkspaceRecord[],
): boolean {
  const deps = when?.dependency;
  if (!deps) return true;
  if (hasDependency(ws, deps)) return true;
  return (
    when.viaWorkspaces === true && workspaces.some((w) => ws.deps.includes(w.name) && hasDependency(w, deps))
  );
}

/** The rules that apply to a file: its workspace passes the rule's `when` (or the rule has none) and `files` match. */
export function rulesFor(
  recipe: Recipe,
  ws: WorkspaceRecord,
  path: string,
  workspaces: readonly WorkspaceRecord[] = [ws],
): RecipeRule[] {
  return recipe.rules.filter(isTsRule).filter((r) => {
    if (!whenApplies(r.when, ws, workspaces)) return false;
    return !r.files || picomatch.isMatch(path, r.files, { dot: true });
  });
}

const typedPatterns = new Map<string, string | null>();

/**
 * The pattern that reads a constructor call with type arguments like the one without: `new Hono($$$A)` gives
 * `new Hono<$$$_>($$$A)`. ast-grep does not match `new Hono<Env>()` against `new Hono($$$A)`, because the type
 * arguments are a node of their own. Only a pattern that is exactly one `new` expression of a name (or a member of one)
 * with an argument list and no type arguments of its own has such a variant; the pattern is read by the parser, so a
 * nested `Hono<{ Bindings: Env; Variables: V }>` in the code needs no text matching.
 */
export function typedConstructorPattern(pattern: string): string | null {
  const hit = typedPatterns.get(pattern);
  if (hit !== undefined) return hit;
  let out: string | null = null;
  try {
    const top = named(parse(Lang.TypeScript, pattern).root());
    const stmt = top.length === 1 && top[0] ? top[0] : null;
    const expr = stmt && kindOf(stmt) === "expression_statement" ? named(stmt)[0] : stmt;
    if (expr && kindOf(expr) === "new_expression" && !expr.field("type_arguments")) {
      const ctor = expr.field("constructor");
      const args = expr.field("arguments");
      if (ctor && args && ["identifier", "member_expression"].includes(kindOf(ctor)))
        out = `new ${ctor.text()}<$$$_>${args.text()}`;
    }
  } catch {
    out = null;
  }
  typedPatterns.set(pattern, out);
  return out;
}

/** Runs one rule over a tree; `error` is set when ast-grep rejects the rule. */
export function findRule(
  rule: Pick<RecipeRule, "rule" | "constraints">,
  root: SgNode,
): { nodes: SgNode[]; error?: string } {
  try {
    const nodes = root.findAll({ rule: rule.rule, constraints: rule.constraints } as never);
    // A rule that is one `new X(...)` pattern also reads `new X<T>(...)`; the nodes of both are one list in source order.
    const pattern = (rule.rule as { pattern?: unknown } | undefined)?.pattern;
    const typed =
      Object.keys(rule.rule).length === 1 && typeof pattern === "string"
        ? typedConstructorPattern(pattern)
        : null;
    if (typed) {
      const more = root.findAll({ rule: { pattern: typed }, constraints: rule.constraints } as never);
      if (more.length > 0)
        return { nodes: [...nodes, ...more].sort((a, b) => a.range().start.index - b.range().start.index) };
    }
    return { nodes };
  } catch (err) {
    return { nodes: [], error: (err as Error).message.split("\n")[0] ?? "invalid rule" };
  }
}

export function matchRules(rules: readonly RecipeRule[], root: SgNode): RuleMatch[] {
  const out: RuleMatch[] = [];
  for (const rule of rules) for (const node of findRule(rule, root).nodes) out.push({ rule, node });
  return out;
}

export interface ExampleResult {
  passed: number;
  failed: string[];
  error?: string;
}

/** Checks a rule's examples: each `match` snippet gives at least one match, each `noMatch` snippet none. */
export function runExamples(rule: RecipeRule): ExampleResult {
  const res: ExampleResult = { passed: 0, failed: [] };
  const count = (snippet: string): number => {
    let best = 0;
    for (const lang of [Lang.TypeScript, Lang.Tsx]) {
      try {
        const r = findRule(rule, parse(lang, snippet).root());
        if (r.error) res.error ??= r.error;
        best = Math.max(best, r.nodes.length);
      } catch {
        // a snippet that does not parse in this language
      }
    }
    return best;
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
// Per-file model

/** What `extract` keeps for a file: the tree and the matches of the rules that apply to it. */
export interface FileFacts extends ModelLike {
  matches: RuleMatch[];
}

export function matchFile(file: AdapterFileContext, recipe: LoadedRecipe | null): FileFacts | undefined {
  if (!recipe?.recipe) return undefined;
  const rules = rulesFor(recipe.recipe, file.ws, file.path, file.workspaces).filter((r) =>
    mayMatch(r, file.source),
  );
  if (rules.length === 0) return undefined;
  const root = rootOf(file);
  if (!root) return undefined;
  const matches = matchRules(rules, root);
  return matches.length > 0 ? { file, root, matches } : undefined;
}

const rk = (n: SgNode): string => {
  const r = n.range();
  return `${r.start.index}:${r.end.index}`;
};
const named = (n: SgNode): SgNode[] =>
  n.children().filter((c) => c.isNamed() && String(c.kind()) !== "comment");
const kindOf = (n: SgNode): string => String(n.kind());

function unparen(n: SgNode): SgNode {
  let x = n;
  while (kindOf(x) === "parenthesized_expression" || kindOf(x) === "non_null_expression") {
    const k = named(x)[0];
    if (!k) break;
    x = k;
  }
  return x;
}

/** `obj.method(...)`: the object, the method name, and the arguments; null for anything else. */
function memberCall(n: SgNode): { obj: SgNode; method: string; args: SgNode[] } | null {
  if (kindOf(n) !== "call_expression") return null;
  const fn = n.field("function");
  if (!fn || kindOf(fn) !== "member_expression") return null;
  const obj = fn.field("object");
  const prop = fn.field("property");
  if (!obj || !prop) return null;
  const a = n.field("arguments");
  return { obj, method: prop.text(), args: a ? named(a) : [] };
}

interface RouterSite {
  key: string;
  base?: PathExpr;
  node: SgNode;
  adapter?: string;
  rule: string;
}

interface Analysis {
  sites: Map<string, RouterSite>;
  /** Name to router key for every router bound to a name in the file (any scope). */
  declared: Map<string, string>;
  /** The declarator of every router bound to a name, by name: a name bound twice is no name to trust (call-return). */
  decls: Map<string, SgNode[]>;
  /** What `passedAsItself` answered, by function and name: every use of a parameter asks. */
  passed: Map<string, boolean>;
  /** The router key of every `this.<field>` that holds one, by class and field (`fieldSlot`). */
  fields: Map<string, string>;
  /** The calls of the file by the text of the callee, read on the first ask. */
  calls?: Map<string, SgNode[]>;
}

// ---------------------------------------------------------------------------------------------------------
// Applying a recipe

interface Env {
  recipe: Recipe;
  passthrough: ReadonlySet<string>;
  callReturn: boolean;
  paramFlow: boolean;
  /** Parameters used as a router by a registration or a mount: scope functions, found by `param-flow`. */
  scopeUses: Map<string, ScopeParam>;
  models: Map<string, FileFacts>;
  analyses: Map<string, Analysis>;
  /** `<path>#<exportedName>` (the default export or any `export { r as name }`) to the named key of the router the file default-exports. */
  aliases: Map<string, string>;
  fileOf: (fileId: string) => AdapterFileContext | undefined;
}

export const captureNodes = (m: RuleMatch, c: string | undefined): SgNode[] => {
  if (!c || c.startsWith("=")) return [];
  if (c.startsWith("$$$"))
    return m.node.getMultipleMatches(c.slice(3)).filter((x) => x.isNamed() && kindOf(x) !== "comment");
  const x = m.node.getMatch(c.slice(1));
  return x ? [x] : [];
};
export const captureNode = (m: RuleMatch, c: string | undefined): SgNode | undefined => captureNodes(m, c)[0];

function pathCtx(env: Env, model: FileFacts, node: SgNode): PathContext {
  return pathContext(model.file, parameterNames(node), env.fileOf);
}

function pathOfCapture(env: Env, model: FileFacts, node: SgNode | undefined, more: boolean): PathExpr | null {
  if (!node) return null;
  const e = parseExpr(node.text());
  return e ? pathOf(pathCtx(env, model, node), e, more) : null;
}

function pathsOfCapture(env: Env, model: FileFacts, node: SgNode | undefined): PathExpr[] {
  if (!node) return [];
  const e = parseExpr(node.text());
  return e ? pathsOf(pathCtx(env, model, node), e) : [];
}

/** Climbs chain calls whose method returns the same router, to the expression the router is bound to. */
function chainTop(env: Env, node: SgNode): SgNode {
  let n = node;
  for (let i = 0; i < 64; i++) {
    const p = n.parent();
    const gp = p?.parent();
    if (p && gp && kindOf(p) === "member_expression" && kindOf(gp) === "call_expression") {
      const obj = p.field("object");
      const callee = gp.field("function");
      const prop = p.field("property");
      if (
        obj &&
        callee &&
        prop &&
        rk(obj) === rk(n) &&
        rk(callee) === rk(p) &&
        env.passthrough.has(prop.text())
      ) {
        n = gp;
        continue;
      }
    }
    break;
  }
  return n;
}

/**
 * The names a file exports a local binding under: `export default r` gives `r` -> `default`,
 * `export { r as name }` and `export const name = r` give `r` -> `name` (not a re-export). A binding exported under its own name needs no alias.
 */
function exportedAliases(root: SgNode | null): Map<string, string[]> {
  const out = new Map<string, string[]>();
  if (!root) return out;
  const add = (local: string, exported: string): void => {
    out.set(local, [...(out.get(local) ?? []), exported]);
  };
  for (const st of root.children()) {
    if (kindOf(st) !== "export_statement" || st.field("source")) continue;
    const value = st.field("value");
    if (value && kindOf(value) === "identifier" && /^export\s+default\b/.test(st.text()))
      add(value.text(), "default");
    // `export const x = r`: `x` is another name for the router `r` (a plain identifier value only).
    const decl = st.field("declaration");
    if (decl && kindOf(decl) === "lexical_declaration") {
      for (const d of decl.children()) {
        if (kindOf(d) !== "variable_declarator") continue;
        const id = d.field("name");
        const v = d.field("value");
        const target = v ? unparen(v) : null;
        if (id && target && kindOf(id) === "identifier" && kindOf(target) === "identifier")
          add(target.text(), id.text());
      }
    }
    for (const clause of st.children()) {
      if (kindOf(clause) !== "export_clause") continue;
      for (const spec of clause.children()) {
        if (kindOf(spec) !== "export_specifier") continue;
        const name = spec.field("name");
        const alias = spec.field("alias");
        if (name && alias && alias.text() !== name.text()) add(name.text(), alias.text());
      }
    }
  }
  return out;
}

const assignedCache = new WeakMap<SgNode, Set<string>>();

/** The names a file assigns to after declaring them (`x = ...`, `x += ...`, `x++`), in any scope. */
function assignedNames(root: SgNode): Set<string> {
  let out = assignedCache.get(root);
  if (!out) {
    out = new Set();
    for (const n of root.findAll({
      rule: { any: [{ kind: "assignment_expression" }, { kind: "augmented_assignment_expression" }] },
    })) {
      const l = n.field("left");
      if (l && kindOf(l) === "identifier") out.add(l.text());
    }
    for (const n of root.findAll({ rule: { kind: "update_expression" } })) {
      const a = n.field("argument");
      if (a && kindOf(a) === "identifier") out.add(a.text());
    }
    assignedCache.set(root, out);
  }
  return out;
}

interface ConstCalls {
  /** The calls the file's own names hold. */
  local: Map<string, SgNode>;
  /** The same calls by the names the file exports them under (`export { made as slack }`); for an import only. */
  exported: Map<string, SgNode>;
}
const constCallCache = new WeakMap<SgNode, ConstCalls>();

/**
 * The calls the top-level `const`s of a file hold, by their names and, apart, by the names they are exported under:
 * `export const slack = createSlack()`, `const made = make(); export { made as slack }`. A name is
 * here only when it is declared once at the top level (a `let`, a function or a second declaration of it is not a
 * constant) and the file never assigns to it. The file is read once.
 */
function constCallsOf(root: SgNode): ConstCalls {
  let out = constCallCache.get(root);
  if (out) return out;
  out = { local: new Map(), exported: new Map() };
  constCallCache.set(root, out);
  const declared = new Map<string, number>();
  const calls = new Map<string, SgNode>();
  const take = (d: SgNode | null | undefined): void => {
    if (!d) return;
    if (kindOf(d) === "function_declaration" || kindOf(d) === "class_declaration") {
      const nm = d.field("name")?.text();
      if (nm) declared.set(nm, (declared.get(nm) ?? 0) + 1);
      return;
    }
    if (kindOf(d) !== "lexical_declaration" && kindOf(d) !== "variable_declaration") return;
    const isConst = d.children()[0]?.text() === "const";
    for (const decl of d.children()) {
      if (kindOf(decl) !== "variable_declarator") continue;
      const id = decl.field("name");
      if (!id || kindOf(id) !== "identifier") continue;
      declared.set(id.text(), (declared.get(id.text()) ?? 0) + 1);
      const v = decl.field("value");
      const init = v ? unparen(v) : null;
      if (isConst && init && kindOf(init) === "call_expression") calls.set(id.text(), init);
    }
  };
  for (const st of root.children()) take(kindOf(st) === "export_statement" ? st.field("declaration") : st);
  const assigned = assignedNames(root);
  const exported = exportedAliases(root);
  for (const [name, call] of calls) {
    if (declared.get(name) !== 1 || assigned.has(name)) continue;
    out.local.set(name, call);
    for (const as of exported.get(name) ?? []) if (!out.exported.has(as)) out.exported.set(as, call);
  }
  return out;
}

function analysis(env: Env, model: FileFacts): Analysis {
  const hit = env.analyses.get(model.file.fileId);
  if (hit) return hit;
  const an: Analysis = {
    sites: new Map(),
    declared: new Map(),
    decls: new Map(),
    passed: new Map(),
    fields: new Map(),
  };
  env.analyses.set(model.file.fileId, an);
  const path = model.file.path;
  const exported = exportedAliases(rootOf(model.file));
  for (const m of model.matches) {
    if (m.rule.emit.kind !== "router") continue;
    const top = chainTop(env, m.node);
    const parent = top.parent();
    let key: string | undefined;
    if (parent && kindOf(parent) === "variable_declarator") {
      const v = parent.field("value");
      const id = parent.field("name");
      if (v && id && kindOf(id) === "identifier" && rk(unparen(v)) === rk(top)) {
        key = symKey(path, id.text());
        an.declared.set(id.text(), key);
        const seen = an.decls.get(id.text()) ?? [];
        if (!seen.some((d) => rk(d) === rk(parent))) an.decls.set(id.text(), [...seen, parent]);
        // A router exported under another name (or as the default) keeps its named key; `#<name>` is an alias of it.
        // (not when the file assigns to the name again: it can stand for another router by then)
        if (!assignedNames(model.root).has(id.text()))
          for (const as of exported.get(id.text()) ?? []) env.aliases.set(symKey(path, as), key);
      }
    }
    if (!key && parent) {
      const slot = heldByField(parent, top);
      if (slot) {
        key = symKey(path, `${slot.name}@${slot.cls.range().start.index}`);
        an.fields.set(fieldSlot(slot.cls, slot.name), key);
      }
    }
    if (!key && kindOf(top) === "class_declaration") {
      const id = top.field("name");
      if (id && (kindOf(id) === "type_identifier" || kindOf(id) === "identifier")) {
        key = symKey(path, id.text());
        an.declared.set(id.text(), key);
        const seen = an.decls.get(id.text()) ?? [];
        if (!seen.some((d) => rk(d) === rk(top))) an.decls.set(id.text(), [...seen, top]);
      }
    }
    if (
      !key &&
      parent &&
      kindOf(parent) === "export_statement" &&
      /^export\s+default\b/.test(parent.text())
    ) {
      key = symKey(path, "default");
    }
    key ??= symKey(path, `@${top.range().start.index}`);
    const emit = m.rule.emit;
    const base = emit.base
      ? (pathOfCapture(env, model, captureNode(m, emit.base), true) ?? undefined)
      : undefined;
    const prev = an.sites.get(rk(m.node));
    an.sites.set(rk(m.node), {
      key,
      node: m.node,
      rule: m.rule.id,
      ...(base ? { base } : prev?.base ? { base: prev.base } : {}),
      ...(emit.data?.adapter ? { adapter: emit.data.adapter } : {}),
    });
  }
  return an;
}

const fieldSlot = (cls: SgNode, name: string): string => `${rk(cls)}.${name}`;

/** The class whose instance `this` is at `node`; null in a plain function, an object's method or outside a class. */
function classOfThis(node: SgNode): SgNode | null {
  for (let a = node.parent(); a; a = a.parent()) {
    const k = kindOf(a);
    if (k === "class_body") return a.parent();
    if (k === "function_declaration" || k === "function_expression" || k.startsWith("generator_function"))
      return null;
    if (k === "method_definition" && kindOf(a.parent() ?? a) !== "class_body") return null;
  }
  return null;
}

/** The class and field of a `this.<field>`, for the class that `this` is there; null for any other expression. */
function thisField(node: SgNode): { cls: SgNode; name: string } | null {
  if (kindOf(node) !== "member_expression") return null;
  const obj = node.field("object");
  const name = node.field("property")?.text();
  if (!obj || kindOf(obj) !== "this" || !name) return null;
  const cls = classOfThis(node);
  return cls ? { cls, name } : null;
}

/**
 * The class field that holds the router `top`: `app = express()` in the class body, or `this.app = express()` in a
 * method. Null when the class gives the field a value anywhere else too: which router it holds is then not known.
 */
function heldByField(parent: SgNode, top: SgNode): { cls: SgNode; name: string } | null {
  let slot: { cls: SgNode; name: string } | null = null;
  const k = kindOf(parent);
  if (k === "public_field_definition" && rk(parent.field("value") ?? parent) === rk(top)) {
    const cls = parent.parent()?.parent();
    const name = parent.field("name")?.text();
    if (cls && name) slot = { cls, name };
  } else if (k === "assignment_expression" && rk(parent.field("right") ?? parent) === rk(top)) {
    const left = parent.field("left");
    slot = left ? thisField(left) : null;
  }
  if (!slot) return null;
  const { cls, name } = slot;
  const assigned = cls.findAll({ rule: { kind: "assignment_expression" } }).filter((a) => {
    const left = a.field("left");
    const at = left ? thisField(left) : null;
    return at?.name === name && rk(at.cls) === rk(cls);
  }).length;
  const initialized = (cls.field("body")?.children() ?? []).filter(
    (d) => kindOf(d) === "public_field_definition" && d.field("name")?.text() === name && d.field("value"),
  ).length;
  return assigned + initialized === 1 ? slot : null;
}

interface Receiver {
  key: string;
  /** Reached through a name, not through the constructor in the declaration chain. */
  ref: boolean;
  /** Base paths written in the chain between the router and the call, in order. */
  bases: PathExpr[];
  /** The key before an export alias was followed; it differs from `key` for a router reached through an alias. */
  raw?: string;
}

/**
 * Where a call can stand for the router its function returns: `env` as the recipe says (the `call-return` helper),
 * `child` also for the child of a mount (one level, no helper needed), `none` never (what a returned expression
 * resolves to is not followed through another call).
 */
type CallMode = "env" | "child" | "none";

function receiver(
  env: Env,
  model: FileFacts,
  node: SgNode,
  depth = 0,
  calls: CallMode = "env",
): Receiver | null {
  if (depth > 6) return null;
  const an = analysis(env, model);
  let n = unparen(node);
  const bases: PathExpr[] = [];
  for (let i = 0; i < 64; i++) {
    const site = an.sites.get(rk(n));
    if (site?.base) bases.push(site.base);
    const mc = memberCall(n);
    if (mc && env.passthrough.has(mc.method)) {
      n = unparen(mc.obj);
      continue;
    }
    break;
  }
  bases.reverse();
  const site = an.sites.get(rk(n));
  if (site) return { key: site.key, ref: false, bases };
  const k = kindOf(n);
  if (k === "identifier" || k === "type_identifier") {
    const name = n.text();
    // A router of another function or block, or one a parameter or a local hides, is not what the name means here.
    const declaredKey = an.declared.has(name) && seesRouter(an, n, name) ? an.declared.get(name) : undefined;
    if (!declaredKey && calls === "child") {
      // A top-level `const` that holds the call of a function, mounted by its name (this file's or an import's).
      const held = constCallKey(env, model, name, depth);
      if (held && !bindsAround(n, name)) return { key: held, ref: true, bases };
    }
    // An import is not the name where a function or block around the use binds the same name.
    let key =
      declaredKey ??
      (importedKey(model.file, name) && !bindsAround(n, name) ? importedKey(model.file, name) : null);
    const raw = key;
    // An export alias applies to a name that came from an import, never to a name declared in this file.
    if (key && !declaredKey) key = env.aliases.get(key) ?? key;
    if (!key && env.paramFlow) {
      // A parameter of the enclosing function: a router only when something mounts or passes one into it.
      const ep = enclosingParameter(n, name);
      const fnName = ep ? functionName(ep.fn) : undefined;
      if (ep && fnName) {
        key = parameterKey(model.file.path, ep.fn, ep.param);
        env.scopeUses.set(key, { key, fileId: model.file.fileId, fnName, index: ep.index });
      }
    }
    return key ? { key, ref: true, bases, ...(raw ? { raw } : {}) } : null;
  }
  if (k === "member_expression") {
    const held = thisField(n);
    const key = held ? an.fields.get(fieldSlot(held.cls, held.name)) : undefined;
    return key ? { key, ref: true, bases } : null;
  }
  if (k === "call_expression" && (calls === "child" || (calls === "env" && env.callReturn))) {
    const key = callReturnKey(
      model,
      n,
      (id) => modelFor(env, id),
      (m, e) => receiver(env, m as FileFacts, e, depth + 1, "none")?.key ?? null,
      (m, name) => ({
        nodes: analysis(env, m as FileFacts).decls.get(name) ?? [],
        assigned: assignedNames(m.root).has(name),
      }),
    );
    return key ? { key, ref: true, bases } : null;
  }
  return null;
}

/**
 * The router a top-level `const` of this file or an imported one holds by a call: the one the called function
 * returns (one level of call, as a call written in place). Null when the name is no such constant, or the function
 * does not return one router.
 */
function constCallKey(env: Env, model: FileFacts, name: string, depth: number): string | null {
  const at = nameHome(model.file, name);
  const home = at ? (at.fileId === model.file.fileId ? model : modelFor(env, at.fileId)) : undefined;
  const imp = model.file.parsed?.imports.find((i) => i.local === name && i.local !== "");
  let call: SgNode | undefined;
  if (home && at) {
    const idx = constCallsOf(home.root);
    if (!imp) call = idx.local.get(name);
    else {
      // The name as the target file exports it comes first; the defining name is for a name exported as it is declared.
      const t = model.file.resolver.resolveSpecifier(model.file.fileId, imp.specifier);
      const direct = t.kind === "file" && t.fileId === at.fileId;
      call = (direct ? idx.exported.get(imp.imported) : undefined) ?? idx.local.get(at.name);
    }
  }
  if (!home || !call) return null;
  return callReturnKey(
    home,
    call,
    (id) => modelFor(env, id),
    (m, e) => receiver(env, m as FileFacts, e, depth + 1, "none")?.key ?? null,
    (m, nm) => ({
      nodes: analysis(env, m as FileFacts).decls.get(nm) ?? [],
      assigned: assignedNames(m.root).has(nm),
    }),
  );
}

/** The declarator, function or class declaration of `name` that the statement `st` is or holds; null when none. */
function declarationOf(st: SgNode, name: string): SgNode | null {
  const k = kindOf(st);
  const inner = k === "export_statement" ? st.field("declaration") : st;
  if (!inner) return null;
  const ik = kindOf(inner);
  if (ik === "function_declaration" || ik === "class_declaration")
    return inner.field("name")?.text() === name ? inner : null;
  if (ik !== "lexical_declaration" && ik !== "variable_declaration") return null;
  return (
    inner.children().find((d) => {
      if (kindOf(d) !== "variable_declarator") return false;
      const id = d.field("name");
      return !!id && patternBindings(id).includes(name);
    }) ?? null
  );
}

/** The `var` declarator of `name` in an inner block of `scope` (a function or the file), outside any function in it. */
function hoistedVarOf(scope: SgNode, name: string): SgNode | null {
  const own = (d: SgNode): boolean => {
    for (let a = d.parent(); a && rk(a) !== rk(scope); a = a.parent()) if (isFunctionNode(a)) return false;
    return true;
  };
  return (
    scope
      .findAll({ rule: { kind: "variable_declaration" } })
      .filter(own)
      .map((st) => declarationOf(st, name))
      .find((d) => d !== null) ?? null
  );
}

/**
 * Whether the parameter `name` of `fn` stands for the top-level router of the same name: `function routes(app) {...};
 * routes(app)`. Every call of the function in the file must pass that router, and one does. A call that passes on a
 * parameter of the same name is read by the calls of its own function, each function once.
 */
function passedAsItself(an: Analysis, fn: SgNode, name: string): boolean {
  const asked = `${rk(fn)}:${name}`;
  let answer = an.passed.get(asked);
  if (answer === undefined) {
    answer = readPassed(an, fn, name);
    an.passed.set(asked, answer);
  }
  return answer;
}

/** The calls of the file of `node` by the text of the callee, read once. */
function callsOf(an: Analysis, node: SgNode, callee: string): SgNode[] {
  if (!an.calls) {
    an.calls = new Map();
    for (const call of node
      .getRoot()
      .root()
      .findAll({ rule: { kind: "call_expression" } })) {
      const text = call.field("function")?.text();
      if (text === undefined) continue;
      const list = an.calls.get(text);
      if (list) list.push(call);
      else an.calls.set(text, [call]);
    }
  }
  return an.calls.get(callee) ?? [];
}

function readPassed(an: Analysis, fn: SgNode, name: string): boolean {
  const todo = [fn];
  const seen = new Set([rk(fn)]);
  let calls = 0;
  for (const f of todo) {
    const fnName = functionName(f);
    const index = parametersOf(f).findIndex((p) => p.text() === name);
    if (!fnName || index < 0) return false;
    for (const call of callsOf(an, fn, fnName)) {
      const args = call.field("arguments");
      const arg = args ? named(args)[index] : undefined;
      if (!arg || arg.text() !== name) return false;
      if (!bindsAround(arg, name)) {
        calls++;
        continue;
      }
      const from = passedOn(arg, name);
      if (!from) return false;
      if (!seen.has(rk(from))) todo.push(from);
      seen.add(rk(from));
    }
  }
  return calls > 0;
}

/** The function whose parameter `name` is what the name means at `use`; null when something else binds it. */
function passedOn(use: SgNode, name: string): SgNode | null {
  for (let a = use.parent(); a; a = a.parent()) {
    if (isFunctionNode(a) && parametersOf(a).some((p) => p.text() === name)) return a;
    if (bindsAt(a, name)) return null;
  }
  return null;
}

/**
 * Whether `name` at `use` can be a router the file declares: the innermost function or block around the use that binds
 * the name declares that router; with no binding around it, a router declared at the top level.
 */
function seesRouter(an: Analysis, use: SgNode, name: string): boolean {
  const routers = new Set((an.decls.get(name) ?? []).map(rk));
  const isRouter = (d: SgNode | null | undefined): boolean => !!d && routers.has(rk(d));
  const inOneOf = (statements: SgNode[]): SgNode | null =>
    statements.map((st) => (st.isNamed() ? declarationOf(st, name) : null)).find((d) => d !== null) ?? null;
  for (let a = use.parent(); a; a = a.parent()) {
    const k = kindOf(a);
    if (isFunctionNode(a)) {
      if (boundNames(a).params.has(name)) return passedAsItself(an, a, name);
      const d = hoistedVarOf(a, name);
      if (d) return isRouter(d);
    } else if (k === "statement_block") {
      const d = inOneOf(a.children());
      if (d) return isRouter(d);
    } else if (k === "switch_body") {
      const d = inOneOf(a.children().flatMap((c) => (c.isNamed() ? c.children() : [])));
      if (d) return isRouter(d);
    } else if (k === "for_statement") {
      const i = a.field("initializer");
      const d = i ? declarationOf(i, name) : null;
      if (d) return isRouter(d);
    } else if (k === "catch_clause" || k === "for_in_statement") {
      if (bindsAt(a, name)) return false;
    } else if (k === "program") {
      return isRouter(inOneOf(a.children()) ?? hoistedVarOf(a, name));
    }
  }
  return false;
}

/**
 * Whether a function or block around `node` binds `name`: a parameter, a declaration (also of a nested block, for a
 * function), a function or class declaration, a catch parameter or a loop variable. Then the name there is not the
 * top-level one of the file. Only the ancestors of the node are read.
 */
function bindsAround(node: SgNode, name: string): boolean {
  for (let a = node.parent(); a; a = a.parent()) if (bindsAt(a, name)) return true;
  return false;
}

/** Whether the ancestor `a` itself binds `name` (see `bindsAround`). */
function bindsAt(a: SgNode, name: string): boolean {
  const declares = (st: SgNode): boolean => declarationOf(st, name) !== null;
  const k = kindOf(a);
  if (isFunctionNode(a)) {
    const { params, locals } = boundNames(a);
    return params.has(name) || locals.has(name);
  }
  if (k === "statement_block" || k === "class_body")
    return a.children().some((st) => st.isNamed() && declares(st));
  if (k === "catch_clause") {
    const p = a.field("parameter");
    return !!p && patternBindings(p).includes(name);
  }
  if (k === "for_statement") {
    const i = a.field("initializer");
    return !!i && declares(i);
  }
  if (k === "for_in_statement") {
    const l = a.field("left");
    return !!l && patternBindings(l).includes(name);
  }
  if (k === "switch_body")
    return a.children().some((c) => c.isNamed() && c.children().some((st) => st.isNamed() && declares(st)));
  return false;
}

/**
 * A method capture that is a name in the place of an argument (`route.on(METHODS, ...)`): the methods of the
 * constant it stands for, or none. Anything else is not a name to read.
 */
function methodNameOf(n: SgNode): string | null {
  let x = n;
  for (let i = 0; i < 8; i++) {
    const k = kindOf(x);
    if (k !== "parenthesized_expression" && k !== "as_expression" && k !== "satisfies_expression") break;
    const inner = named(x)[0];
    if (!inner) break;
    x = inner;
  }
  return kindOf(x) === "identifier" && n.parent() && kindOf(n.parent() as SgNode) === "arguments"
    ? x.text()
    : null;
}

function methodsOf(m: RuleMatch, c: string, constant?: (name: string) => string[] | null): string[] {
  if (c.startsWith("=")) return [c.slice(1).toUpperCase()];
  const n = captureNode(m, c);
  if (!n) return [];
  // A name given as an argument stands for a constant or for nothing: its own text is never a method.
  const ref = methodNameOf(n);
  if (ref !== null) return bindsAround(n, ref) ? [] : (constant?.(ref) ?? []);
  const e = parseExpr(n.text());
  const list =
    isNode(e) && e.type === "ArrayExpression"
      ? nodeArray(e.elements)
          .map((x) => stringValue(x))
          .filter((x): x is string => x !== null)
      : [stringValue(e) ?? n.text()];
  return list.map((x) => x.toUpperCase()).filter((x) => /^[A-Z]+$/.test(x));
}

/**
 * The methods of a request site. Unlike an endpoint's, a method capture that is neither string text nor a member name
 * (a variable, a call) is not readable: it gives no method rather than its source text upper-cased.
 */
function requestMethodsOf(m: RuleMatch, c: string): string[] {
  if (c.startsWith("=")) return methodsOf(m, c);
  const n = captureNode(m, c);
  if (!n) return [];
  // A captured member name (`$R.$M($URL)`) is the method itself.
  const e = kindOf(n) === "property_identifier" ? null : parseExpr(n.text());
  const list =
    kindOf(n) === "property_identifier"
      ? [n.text()]
      : isNode(e) && e.type === "ArrayExpression"
        ? nodeArray(e.elements).map((x) => stringValue(x))
        : [stringValue(e)];
  return list
    .filter((x): x is string => x !== null)
    .map((x) => x.toUpperCase())
    .filter((x) => /^[A-Z]+$/.test(x));
}

/**
 * The call a `request` rule's match stands for: a pattern such as `await fetch($URL)` or `(fetch($URL))` matches the
 * node around the call, and the site is the call itself. The matched node when there is no call inside.
 */
function requestCall(node: SgNode): SgNode {
  let n = node;
  while (kindOf(n) === "await_expression" || kindOf(n) === "parenthesized_expression") {
    const inner = named(n)[0];
    if (!inner) break;
    n = inner;
  }
  return kindOf(n) === "call_expression" ? n : node;
}

/** A path expression with every constant the reader can resolve (of this or an imported file) replaced by its text. */
function resolveConstParts(
  expr: PathExpr,
  read: ReturnType<typeof makeReader>,
  fileOf: (fileId: string) => AdapterFileContext | undefined,
): PathExpr {
  const out: PathExpr = [];
  for (const part of expr) {
    let piece = part;
    if (typeof part !== "string" && part.sym) {
      const r = read([[part]]);
      if (!r.reason && r.values[0] !== undefined) piece = r.values[0];
      else if (!part.rebound && isEnvConstant(part.sym, fileOf)) piece = { ...part, env: true };
    }
    const last = out[out.length - 1];
    if (typeof piece === "string" && typeof last === "string") out[out.length - 1] = last + piece;
    else out.push(piece);
  }
  return out;
}

/** A place where the code makes an HTTP request, found by a `request` rule. The engine makes no node or edge for it. */
export interface RequestSite {
  /** The rule id. */
  rule: string;
  file: string;
  line: number;
  /** Start offset of the matched node (in memory only); two sites with the same file and start are one call. */
  start: number;
  /** Position of the rule in the recipe (in memory only): of two rules on one call, the lower one wins. */
  order: number;
  /** The enclosing symbol id, or the file id for module-level code. */
  caller: string;
  /** Upper case. */
  methods: string[];
  /** Alternatives, with the receiver's prefix already joined. */
  paths: PathExpr[];
  /** `leading-base` removed a first part that was not text. */
  baseDropped: boolean;
  /**
   * Per path of `paths`: what `leading-base` removed from it (an environment member, or a part that cannot be read),
   * null when nothing. Absent on the sites of Go rules, whose paths are matched whole.
   */
  leads?: (BaseLead | null)[];
  /** Why no path could be read; absent when one could. */
  unreadable?: string;
}

/** What `applyRecipe` returns: the nodes and edges, and the request sites (no node or edge stands for them). */
export interface RecipeResult extends AdapterOutput {
  requestSites: RequestSite[];
}

interface HandlerInfo {
  handler: string;
  handlerSymbol: string | null;
  handlerSpan?: { start: number; end: number };
}

function handlerInfo(model: FileFacts, n: SgNode): HandlerInfo {
  const e = parseExpr(n.text());
  const handler = handlerLabel(e);
  if (isFnNode(e)) {
    const r = n.range();
    return {
      handler,
      handlerSymbol: enclosingSymbol(model.file.parsed, model.file.fileId, r.start.index),
      handlerSpan: spanOf(model.file.source, { type: "x", start: r.start.index, end: r.end.index } as Node),
    };
  }
  if (isNode(e) && e.type === "Identifier") {
    const name = e.name as string;
    const direct = symbolForName(model.file.parsed, model.file.fileId, name, model.file.resolver);
    if (direct) return { handler, handlerSymbol: direct };
    // Class methods (e.g. NestJS controllers) are indexed as `ClassName.methodName`, so match the method symbol at
    // this node's line (or uniquely in the file when referenced by bare method name).
    const syms = model.file.parsed?.symbols ?? [];
    const line = n.range().start.line + 1;
    const suffix = `.${name}`;
    const atLine = syms.find((s) => s.name.endsWith(suffix) && s.startLine <= line && line <= s.endLine);
    if (atLine) return { handler, handlerSymbol: atLine.id };
    const matches = syms.filter((s) => s.name.endsWith(suffix));
    if (matches.length === 1 && matches[0]) return { handler, handlerSymbol: matches[0].id };
    return { handler, handlerSymbol: null };
  }
  return { handler, handlerSymbol: null };
}

export function applyRecipe(args: {
  root: string;
  repo: string;
  workspaces: readonly WorkspaceRecord[];
  recipe: LoadedRecipe | null;
  files: readonly { file: AdapterFileContext; facts: FileFacts | undefined }[];
  parsed: { get(fileId: string): ParsedFile | undefined };
  resolver: AdapterFileContext["resolver"];
  fileOf: (fileId: string) => AdapterFileContext | undefined;
  /** The time that completed receiver checks may use in this index run; shared with the other callers. */
  receiverBudget?: CompletedBudget;
}): RecipeResult {
  const recipe = args.recipe?.recipe;
  if (!recipe) return { nodes: [], edges: [], requestSites: [] };
  const models = new Map<string, FileFacts>();
  for (const f of args.files) if (f.facts) models.set(f.file.fileId, f.facts);
  const env: Env = {
    recipe,
    passthrough: new Set(recipe.passthrough ?? []),
    callReturn: recipe.helpers.includes("call-return"),
    paramFlow: recipe.helpers.includes("param-flow"),
    scopeUses: new Map(),
    models,
    analyses: new Map(),
    aliases: new Map(),
    fileOf: args.fileOf,
  };
  const ordered = [...models.values()];
  const deps = { rootOf, fileOf: args.fileOf };
  const decls = new ReceiverDecls(deps);

  const apps = new Map<string, AppDecl>();
  const registrations: Registration[] = [];
  const mounts: Mount[] = [];
  const middleware: MiddlewareSite[] = [];
  const routeFacts: RouteFact[] = [];
  const genericRoutes: { fact: RouteFact; routeId: string }[] = [];
  const scopes = new Map<string, ScopeParam>();
  const packageDirs = new Map<string, boolean>();
  const fileEndpointNodes: AdapterNode[] = [];
  const fileEndpointEdges: EdgeRecord[] = [];
  const fileEndpointIds = new Map<string, IdAllocator>();

  const requestSites: RequestSite[] = [];
  const requestSeen = new Set<string>();
  const requestRead = makeReader(args.fileOf);
  const leadingBase = recipe.helpers.includes("leading-base");
  let runner: RegexRunner | undefined;
  const skippedRequests = new Set<string>();
  const timedOut: TimedOutRule[] = [];
  // The calls (rule, file, position) whose receiver the check turned away, for the gate's yield.
  const rejectedRequests = new Set<string>();
  const check = new ReceiverCheck(
    () => (runner ??= new RegexRunner()),
    args.receiverBudget ?? new CompletedBudget(),
  );

  const declareScope = (file: AdapterFileContext, key: string, sp?: ScopeParam): void => {
    if (!apps.has(key)) apps.set(key, { key, base: [], file, scope: true });
    if (sp) scopes.set(key, sp);
  };

  // Routers, in file order; the first declaration of a key keeps it.
  const declared = new Set<string>();
  for (const model of ordered) {
    const an = analysis(env, model);
    const mine = new Map<string, { base: [number, PathExpr][]; rule: string }>();
    for (const s of an.sites.values()) {
      const e = mine.get(s.key) ?? { base: [], rule: s.rule };
      if (s.base) e.base.push([s.node.range().end.index, s.base]);
      mine.set(s.key, e);
    }
    for (const [key, e] of mine) {
      if (declared.has(key)) continue;
      declared.add(key);
      apps.set(key, {
        key,
        base: e.base.sort((a, b) => a[0] - b[0]).map((b) => b[1]),
        file: model.file,
        rule: e.rule,
      });
    }
  }

  for (const model of ordered) {
    const claimed = new Set<string>();
    const lastPath = new Map<string, PathExpr>();
    // Source order, inner calls of a chain first; the recipe's rule order decides which rule claims a call two match.
    const sorted = [...model.matches];
    const ruleIndex = new Map(recipe.rules.map((r, i) => [r.id, i]));
    sorted.sort((a, b) => {
      const ra = a.node.range();
      const rb = b.node.range();
      return (
        ra.start.index - rb.start.index ||
        ra.end.index - rb.end.index ||
        (ruleIndex.get(a.rule.id) ?? 0) - (ruleIndex.get(b.rule.id) ?? 0)
      );
    });
    for (const m of sorted) {
      const emit = m.rule.emit;
      const line = m.node.range().start.line + 1;
      if (emit.kind === "mount") {
        if (claimed.has(`m${rk(m.node)}`)) continue;
        const parent = captureNode(m, emit.parent);
        const childNodes = captureNodes(m, emit.child);
        if (!parent || childNodes.length === 0) continue;
        const p = receiver(env, model, parent);
        if (!p) continue;
        let prefix: PathExpr | null = null;
        if (emit.prefix) {
          prefix = pathOfCapture(env, model, captureNode(m, emit.prefix), true);
          if (!prefix) continue;
        }
        for (const childNode of childNodes) {
          let child: string | null = null;
          if (emit.childIsScope) {
            const c = unparen(childNode);
            if (isFunctionNode(c)) {
              const prm = parametersOf(c)[0];
              if (prm) {
                child = parameterKey(model.file.path, c, prm);
                declareScope(model.file, child);
              }
            } else if (kindOf(c) === "identifier") {
              const sym = symbolForName(model.file.parsed, model.file.fileId, c.text(), model.file.resolver);
              const fileId = sym ? fileIdOfSymId(sym) : undefined;
              const name = sym ? nameOfSymId(sym) : undefined;
              const sp = fileId && name ? scopeParamOf((id) => modelFor(env, id), fileId, name) : null;
              if (sp) {
                child = sp.key;
                declareScope(args.fileOf(sp.fileId) ?? model.file, child, sp);
              }
            }
          } else {
            const c = receiver(env, model, childNode, 0, "child");
            child = c?.key ?? null;
            // A router mounted on itself only because an alias names it twice is left as it was read without the alias.
            if (c && child === p.key && (c.raw !== c.key || p.raw !== p.key)) child = null;
          }
          if (!child) continue;
          claimed.add(`m${rk(m.node)}`);
          mounts.push({
            app: p.key,
            ref: p.ref,
            child,
            pieces: [...p.bases, ...(prefix ? [prefix] : [])],
            line,
            file: model.file,
            rule: m.rule.id,
          });
        }
      } else if (emit.kind === "endpoint") {
        if (claimed.has(`e${rk(m.node)}`)) continue;
        const recvNode = captureNode(m, emit.receiver);
        if (!recvNode) continue;
        const recv = receiver(env, model, recvNode);
        if (!recv) continue;
        const methods = methodsOf(m, emit.method, (nm) => {
          const at = nameHome(model.file, nm);
          return at ? methodsOfConst(at, args.fileOf) : null;
        });
        let handlers = captureNodes(m, emit.handler);
        const pathNode = captureNode(m, emit.path);
        let paths: PathExpr[] = pathNode
          ? pathsOfCapture(env, model, pathNode)
          : emit.path === undefined && !emit.pathFromChain
            ? [[]]
            : [];
        if (paths.length === 0 && emit.pathFromChain) {
          let prev: PathExpr | undefined;
          for (let n: SgNode | undefined = unparen(recvNode), i = 0; n && i < 64; i++) {
            prev = lastPath.get(rk(n));
            if (prev) break;
            const mc = memberCall(n);
            n = mc && env.passthrough.has(mc.method) ? unparen(mc.obj) : undefined;
          }
          if (prev) {
            paths = [prev];
            if (pathNode) handlers = [pathNode, ...handlers];
          }
        }
        if (paths.length === 0 || handlers.length === 0 || methods.length === 0) continue;
        const last = handlers[handlers.length - 1] as SgNode;
        const h = handlerInfo(model, last);
        const mws = handlers.slice(0, -1).map((x) => handlerLabel(parseExpr(x.text())));
        claimed.add(`e${rk(m.node)}`);
        lastPath.set(rk(m.node), paths[paths.length - 1] as PathExpr);
        for (const p of paths) {
          registrations.push({
            app: recv.key,
            ref: recv.ref,
            methods,
            pieces: [...recv.bases, p],
            ...h,
            middleware: mws,
            line,
            file: model.file,
            rule: m.rule.id,
            ...(emit.data?.adapter ? { adapter: emit.data.adapter } : {}),
          });
        }
      } else if (emit.kind === "fileEndpoint") {
        if (claimed.has(`f${rk(m.node)}`)) continue;
        const urlPath = nextEndpointPath(
          args.root,
          model.file.ws.dir,
          model.file.path,
          emit.convention,
          packageDirs,
        );
        const methodNode = captureNode(m, emit.method);
        if (urlPath === null || (emit.method !== undefined && !methodNode)) continue;
        const method = methodNode
          ? methodNode
              .text()
              .replace(/^["']|["']$/g, "")
              .toUpperCase()
          : "ALL";
        if (!/^[A-Z]+$/.test(method)) continue;
        // A pages API file has one handler, its default export; an app-router file exports one per method.
        const pagesApi = emit.convention === "next-pages-api";
        const handler = pagesApi
          ? model.file.parsed?.exports.find((e) => e.exported === "default")?.local
          : methodNode?.text();
        if (handler === undefined) continue;
        claimed.add(`f${rk(m.node)}`);
        const sym = pagesApi
          ? model.file.resolver.resolveSymbol(model.file.fileId, "default")
          : (symbolForName(model.file.parsed, model.file.fileId, handler, model.file.resolver) ??
            // `export { handler as GET }`, here or from another file: the export's name is no symbol of its own.
            model.file.resolver.resolveSymbol(model.file.fileId, handler));
        const ws = model.file.ws.id;
        const label = `${method} ${urlPath}`;
        const take = (fileEndpointIds.get(ws) ??
          fileEndpointIds.set(ws, new IdAllocator()).get(ws)) as IdAllocator;
        const id = take.take(endpointId(args.repo, workspaceNameOfId(ws), label));
        fileEndpointNodes.push({
          id,
          kind: "endpoint",
          ws,
          label,
          fileId: model.file.fileId,
          data: {
            ...(emit.data?.adapter ? { adapter: emit.data.adapter } : {}),
            method,
            path: urlPath,
            routePath: urlPath,
            handler,
            file: model.file.path,
            line,
          },
          rules: [m.rule.id],
        });
        if (sym) {
          fileEndpointEdges.push({
            src: id,
            dst: sym,
            kind: "handles",
            confidence: "high",
            count: 1,
            evidence: [`${model.file.path}:${line}`],
            fileId: model.file.fileId,
            rules: [m.rule.id],
          });
        }
      } else if (emit.kind === "middleware") {
        if (claimed.has(`w${rk(m.node)}`)) continue;
        const recvNode = captureNode(m, emit.receiver);
        if (!recvNode) continue;
        const recv = receiver(env, model, recvNode);
        if (!recv) continue;
        const handlers = captureNodes(m, emit.handler);
        const pathNode = captureNode(m, emit.path);
        const path: PathExpr | null = pathNode
          ? pathOfCapture(env, model, pathNode, handlers.length > 0)
          : ["*"];
        if (!path || handlers.length === 0) continue;
        claimed.add(`w${rk(m.node)}`);
        for (const hn of handlers) {
          middleware.push({
            app: recv.key,
            ref: recv.ref,
            pieces: [...recv.bases, path],
            label: handlerLabel(parseExpr(hn.text())),
            line,
            file: model.file,
            rule: m.rule.id,
            ...(emit.data?.adapter ? { adapter: emit.data.adapter } : {}),
          });
        }
      } else if (emit.kind === "request") {
        if (skippedRequests.has(m.rule.id)) continue;
        const at = requestCall(m.node);
        const seenKey = `${m.rule.id}\0${model.file.fileId}\0${at.range().start.index}`;
        if (requestSeen.has(seenKey)) continue;
        let prefix = "";
        if (emit.receiver) {
          const recvNode = captureNode(m, emit.receiver);
          const decl = recvNode && emit.receiverDecl ? decls.of(model.file, recvNode) : null;
          if (emit.receiverDecl) {
            if (!decl) {
              rejectedRequests.add(seenKey);
              continue;
            }
            // The pattern is the recipe's: it runs in the runner's worker under a time budget.
            const v = check.check(emit.receiverDecl, decl);
            if (v.status === "failed") {
              skippedRequests.add(m.rule.id);
              const why = runFailure(v.result as Extract<TextRun, { ok: false }>, runner as RegexRunner);
              if (v.result.reason === "timeout") timedOut.push({ rule: m.rule.id, why });
              process.stderr.write(`CodePlumb: recipe rule ${m.rule.id} skipped: ${why}\n`);
              continue;
            }
            if (v.status === "none") {
              rejectedRequests.add(seenKey);
              continue;
            }
            prefix = v.group ?? "";
          }
        }
        const methods = requestMethodsOf(m, emit.method);
        const pathNode = captureNode(m, emit.path);
        const written: PathExpr[] = (
          emit.path.startsWith("=") ? [[emit.path.slice(1)]] : pathsOfCapture(env, model, pathNode)
        ).map((p) => resolveConstParts(p, requestRead, args.fileOf));
        let baseDropped = false;
        const paths: PathExpr[] = [];
        // What stood before each path when `leading-base` dropped it (the linker matches such a path by its end).
        const leads: (BaseLead | null)[] = [];
        for (const p of written) {
          const read = requestPath(p, prefix, leadingBase);
          if (!read) continue;
          if (read.baseDropped) baseDropped = true;
          paths.push(read.path);
          leads.push(read.baseDropped ? pathLead(p) : null);
        }
        requestSeen.add(seenKey);
        const unreadable =
          paths.length === 0
            ? "path is not text"
            : methods.length === 0
              ? "method is not readable"
              : undefined;
        requestSites.push({
          rule: m.rule.id,
          file: model.file.path,
          line: at.range().start.line + 1,
          start: at.range().start.index,
          order: ruleIndex.get(m.rule.id) ?? 0,
          caller: enclosingSymbol(model.file.parsed, model.file.fileId, at.range().start.index),
          methods,
          paths,
          baseDropped,
          leads,
          ...(unreadable ? { unreadable } : {}),
        });
      } else if (emit.kind === "route" || emit.kind === "fileRoute") {
        const idNode = captureNode(m, emit.id);
        const idExpr = idNode ? parseExpr(idNode.text()) : null;
        const idArg = idExpr ? (stringValue(idExpr) ?? undefined) : undefined;
        const optNode = captureNode(m, emit.options);
        const fact: RouteFact = {
          file: model.file,
          ...(idArg !== undefined ? { idArg } : {}),
          rule: m.rule.id,
          root: emit.root === true,
          options: readOptions(optNode ? parseExpr(optNode.text()) : null),
          ...(emit.data?.adapter ? { adapter: emit.data.adapter } : {}),
        };
        // The first route declaration of a file is the file's route.
        if (
          routeFacts.some((r) => r.file === model.file) ||
          genericRoutes.some((r) => r.fact.file === model.file)
        )
          continue;
        if (emit.kind === "fileRoute") routeFacts.push(fact);
        else if (idArg !== undefined || emit.root)
          genericRoutes.push({ fact, routeId: emit.root ? ROUTE_ROOT_ID : (idArg as string) });
      }
    }
  }

  // Parameters that receive a router through a call.
  if (env.paramFlow) {
    for (const [key, sp] of env.scopeUses) {
      const file = args.fileOf(sp.fileId);
      if (file) declareScope(file, key, sp);
    }
    const found = new Map<string, ScopeParam>(scopes);
    const flows = flowLinks(
      [...found.values()],
      ordered,
      (m, e) => receiver(env, m as FileFacts, e)?.key ?? null,
    );
    for (const f of flows) {
      mounts.push({ app: f.from, ref: true, child: f.to, pieces: [], line: f.line, file: f.file });
    }
  }

  runner?.close();
  requestSites.sort((a, b) => cmp(a.file, b.file) || a.line - b.line || cmp(a.rule, b.rule));

  const out = composeMountGraph({
    repo: args.repo,
    apps,
    registrations,
    mounts,
    middleware,
    read: requestRead,
  });
  const nodes: AdapterNode[] = [...out.nodes];
  const edges = [...out.edges];
  nodes.push(...fileEndpointNodes);
  edges.push(...fileEndpointEdges);

  if (routeFacts.length > 0) {
    const r = composeFileRoutes({
      root: args.root,
      repo: args.repo,
      convention: "tanstack-router",
      workspaces: args.workspaces,
      facts: routeFacts,
      parsed: args.parsed,
      resolver: args.resolver,
    });
    const ruleOfFile = new Map(routeFacts.map((f) => [f.file.fileId, f.rule]));
    for (const n of r.nodes) {
      const rule = ruleOfFile.get(n.fileId);
      nodes.push(rule ? { ...n, rules: [rule] } : n);
    }
    edges.push(...r.edges);
  }
  for (const { fact, routeId } of genericRoutes) {
    const wsn = workspaceNameOfId(fact.file.ws.id);
    nodes.push({
      id: makeRouteId(args.repo, wsn, routeId),
      kind: "route",
      ...(fact.rule ? { rules: [fact.rule] } : {}),
      ws: fact.file.ws.id,
      label: routeId,
      fileId: fact.file.fileId,
      data: {
        ...(fact.adapter ? { adapter: fact.adapter } : {}),
        routeId,
        urlPath: routeId,
        path: fact.file.path,
        options: fact.options.keys,
        ...(fact.root ? { root: true } : {}),
        ...(fact.options.component ? { component: fact.options.component } : {}),
        ...(fact.options.loader ? { loader: fact.options.loader } : {}),
        ...(fact.options.beforeLoad ? { beforeLoad: fact.options.beforeLoad } : {}),
      },
    });
  }
  const rejectedReceivers = rejectedCounts(rejectedRequests, skippedRequests);
  return { nodes, edges, requestSites, rejectedReceivers, timedOut };
}

/** The model of a file; a file no rule matched in gets a model with no matches (its functions can still be read). */
function modelFor(env: Env, id: string): FileFacts | undefined {
  const hit = env.models.get(id);
  if (hit) return hit;
  const file = env.fileOf(id);
  const root = file ? rootOf(file) : null;
  return file && root ? { file, root, matches: [] } : undefined;
}
