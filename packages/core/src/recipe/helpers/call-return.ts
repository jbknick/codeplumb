import type { SgNode } from "@ast-grep/napi";
import { type AdapterFileContext, symbolForName } from "../../adapters/framework.js";
import { fileIdOfSymId, nameOfSymId } from "../../ids.js";
import { enclosingFunctions } from "./resolve-names.js";

/**
 * Helper `call-return`: a mounted `articleRouter()` or `createApp()` is the router that function returns. The callee
 * is an identifier resolved to a function of this file or of an imported file; the router is whatever its
 * `return`s (or its expression body) name. A function whose returns name two different routers stays unresolved.
 */

export interface ModelLike {
  file: AdapterFileContext;
  root: SgNode;
}

const functionIndex = new WeakMap<SgNode, Map<string, SgNode | null>>();

/**
 * The function nodes and declarators a top-level statement declares: `function f() {}`, `const f = ...`, and the
 * `export` and `export default` forms of both. Nothing inside a function or a block is a top-level declaration.
 */
function topLevelDeclarations(root: SgNode): SgNode[] {
  const out: SgNode[] = [];
  const take = (d: SgNode | null): void => {
    if (!d) return;
    const k = String(d.kind());
    if (k === "function_declaration" || k === "class_declaration") out.push(d);
    else if (k === "lexical_declaration" || k === "variable_declaration")
      for (const c of d.children()) if (String(c.kind()) === "variable_declarator") out.push(c);
  };
  for (const st of root.children()) {
    if (String(st.kind()) === "export_statement") take(st.field("declaration") ?? st.field("value"));
    else take(st);
  }
  return out;
}

/**
 * The function node declared as `name` at the top level of a file: `function name() {}` or `const name = () => {}`,
 * exported or not. A name with a second top-level binding (another function, a `var`, `let`, `const` or class) is none; a function nested inside another is
 * not a top-level symbol and is never found. The file is read once for all names.
 */
export function findFunction(root: SgNode, name: string): SgNode | null {
  let index = functionIndex.get(root);
  if (!index) {
    index = new Map();
    const bindings = new Map<string, number>();
    for (const decl of topLevelDeclarations(root)) {
      const id = decl.field("name");
      if (!id) continue;
      const nm = id.text();
      const isFn = String(decl.kind()) === "function_declaration";
      const v = isFn ? decl : decl.field("value");
      const fn = v && /function|arrow/.test(String(v.kind())) ? v : null;
      bindings.set(nm, (bindings.get(nm) ?? 0) + 1);
      if (!index.has(nm)) index.set(nm, fn);
    }
    for (const [nm, count] of bindings) if (count > 1) index.set(nm, null);
    functionIndex.set(root, index);
  }
  return index.get(name) ?? null;
}

/** The function an identifier called in `model` stands for: `{ fileId, name }`, or null. */
export function calleeFunction(model: ModelLike, call: SgNode): { fileId: string; name: string } | null {
  const fn = call.field("function");
  if (!fn || String(fn.kind()) !== "identifier") return null;
  const sym = symbolForName(model.file.parsed, model.file.fileId, fn.text(), model.file.resolver);
  if (!sym) return null;
  const fileId = fileIdOfSymId(sym);
  const name = nameOfSymId(sym);
  return fileId && name ? { fileId, name } : null;
}

/** The expressions a function returns (an arrow's expression body, or each `return` of its own body). */
export function returnedExpressions(fn: SgNode): SgNode[] {
  const body = fn.field("body");
  if (!body) return [];
  if (String(body.kind()) !== "statement_block") return [body];
  const out: SgNode[] = [];
  for (const r of fn.findAll({ rule: { kind: "return_statement" } })) {
    const owner = enclosingFunctions(r)[0];
    if (!owner || owner.range().start.index !== fn.range().start.index) continue;
    const e = r.children().find((c) => c.isNamed() && String(c.kind()) !== "comment");
    if (e) out.push(e);
  }
  return out;
}

const kindOf = (n: SgNode): string => String(n.kind());
const named = (n: SgNode): SgNode[] => n.children().filter((c) => c.isNamed() && kindOf(c) !== "comment");

/** A function declared `export default`: a call of it is not followed (a default export has no name to call it by). */
function isDefaultExport(fn: SgNode): boolean {
  const owner = kindOf(fn) === "function_declaration" ? fn : (fn.parent()?.parent() ?? null);
  const st = owner?.parent();
  return !!st && kindOf(st) === "export_statement" && /^export\s+default\b/.test(st.text());
}

/** The name a returned expression ends in: through parentheses, casts and chain calls on it (`app.get(...)`). */
function rootName(expr: SgNode): string | null {
  let n = expr;
  for (let i = 0; i < 64; i++) {
    const k = kindOf(n);
    if (
      k === "parenthesized_expression" ||
      k === "non_null_expression" ||
      k === "as_expression" ||
      k === "satisfies_expression"
    ) {
      const inner = named(n)[0];
      if (!inner) return null;
      n = inner;
    } else if (k === "call_expression") {
      const f = n.field("function");
      if (!f || kindOf(f) !== "member_expression") return null;
      const o = f.field("object");
      if (!o) return null;
      n = o;
    } else break;
  }
  return kindOf(n) === "identifier" ? n.text() : null;
}

/** The names a binding pattern declares; a default value, a type and a property key are not among them. */
export function patternBindings(n: SgNode): string[] {
  switch (kindOf(n)) {
    case "identifier":
    case "shorthand_property_identifier_pattern":
      return [n.text()];
    case "required_parameter":
    case "optional_parameter": {
      const p = n.field("pattern");
      return p ? patternBindings(p) : [];
    }
    case "assignment_pattern":
    case "object_assignment_pattern": {
      const left = n.field("left");
      return left ? patternBindings(left) : [];
    }
    case "pair_pattern": {
      const value = n.field("value");
      return value ? patternBindings(value) : [];
    }
    case "formal_parameters":
    case "object_pattern":
    case "array_pattern":
    case "rest_pattern":
      return n
        .children()
        .filter((c) => c.isNamed())
        .flatMap(patternBindings);
    default:
      return [];
  }
}

/** Every name a function binds in its own body: its parameters, and what it declares (not what a function inside it does). */
export function boundNames(fn: SgNode): { params: Set<string>; locals: Map<string, number> } {
  const params = new Set<string>();
  const locals = new Map<string, number>();
  for (const holder of [fn.field("parameters"), fn.field("parameter")]) {
    if (holder) for (const nm of patternBindings(holder)) params.add(nm);
  }
  const own = (n: SgNode): boolean =>
    enclosingFunctions(n)[0]?.range().start.index === fn.range().start.index;
  const add = (n: SgNode): void => {
    for (const nm of patternBindings(n)) locals.set(nm, (locals.get(nm) ?? 0) + 1);
  };
  for (const d of fn.findAll({ rule: { kind: "variable_declarator" } })) {
    const id = d.field("name");
    if (id && own(d)) add(id);
  }
  for (const d of fn.findAll({
    rule: { any: [{ kind: "function_declaration" }, { kind: "class_declaration" }] },
  })) {
    const id = d.field("name");
    if (id && own(d)) add(id);
  }
  return { params, locals };
}

/**
 * Whether a returned name is the router the engine's name-keyed table says it is. Router keys are file-wide names, so a
 * name is trusted only when nothing else could be meant: a parameter of the function is never a router; a name the
 * function declares is its own router only when it is the one declaration of that name in the file; a name it does not
 * declare is the file's one top-level router of that name; a name no router of the file declares is left to the import
 * resolution. A router that is assigned to again after its declaration is never trusted.
 */
function nameIsRouter(fn: SgNode, name: string, decls: readonly SgNode[], assigned: boolean): boolean {
  const { params, locals } = boundNames(fn);
  if (params.has(name)) return false;
  const local = locals.get(name) ?? 0;
  if (decls.length === 0) return local === 0;
  const d = decls[0];
  if (decls.length !== 1 || !d) return false;
  if (assigned) return false;
  const home = enclosingFunctions(d)[0];
  if (local > 0) return local === 1 && home?.range().start.index === fn.range().start.index;
  return home === undefined;
}

/**
 * The key of the router a call returns. `resolve` turns an expression of the callee's file into a router key (the
 * same resolution the engine uses everywhere). Every returned expression is resolved and those that resolve to
 * nothing (`return null`) are dropped; the function stands for a router only when exactly one distinct key remains,
 * so a mount never takes a prefix from a guess between two routers.
 */
export function callReturnKey(
  model: ModelLike,
  call: SgNode,
  modelOf: (fileId: string) => ModelLike | undefined,
  resolve: (model: ModelLike, expr: SgNode) => string | null,
  routerDecls: (model: ModelLike, name: string) => { nodes: readonly SgNode[]; assigned: boolean },
): string | null {
  const target = calleeFunction(model, call);
  if (!target) return null;
  const tm = modelOf(target.fileId);
  if (!tm) return null;
  const fn = findFunction(tm.root, target.name);
  if (!fn || isDefaultExport(fn)) return null;
  const keys = new Set<string>();
  for (const expr of returnedExpressions(fn)) {
    const name = rootName(expr);
    if (name !== null) {
      const d = routerDecls(tm, name);
      if (!nameIsRouter(fn, name, d.nodes, d.assigned)) continue;
    }
    const k = resolve(tm, expr);
    if (k) keys.add(k);
  }
  return keys.size === 1 ? ([...keys][0] ?? null) : null;
}
