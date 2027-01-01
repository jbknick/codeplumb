import {
  type AdapterFileContext,
  type AdapterResolver,
  stringConstants,
  stringValue,
  symbolForName,
} from "../../adapters/framework.js";
import { urlTexts } from "../../adapters/requestBase.js";
import { envRead, evalUrl, moduleScope, patternNames } from "../../adapters/urlEval.js";
import { fileIdOfSymId, nameOfSymId } from "../../ids.js";
import { chainName, isNode, type Node, nodeArray, unwrap, visit } from "../../parse/ast.js";

/**
 * Helper `const-strings`: a path argument that is an identifier reads the `const` string it names, also when the
 * constant is imported from another file, and `Enum.Member` reads the text a TypeScript `enum` gives that member. A path
 * is a list of pieces; a piece is text, or a constant to read once
 * every file is known (`sym` names where an import points). A piece nobody can read is written `{name}` (spec
 * section 9) and the site gets a `reason`.
 */

/**
 * A piece that is not text: `env` marks an environment member written in place (`process.env.X`), `rebound` an imported
 * name the file also binds itself.
 */
export type PathPart = string | { name: string; sym?: string; param?: boolean; env?: true; rebound?: true };
export type PathExpr = PathPart[];

export interface PathContext {
  ctx: AdapterFileContext;
  /** Top-level `const NAME = "text"` of the file. */
  consts: Map<string, string>;
  /** Names of the parameters of the functions around the site. */
  params: ReadonlySet<string>;
  /** Any read file, so the members of an imported enum can be found. */
  fileOf: (fileId: string) => AdapterFileContext | undefined;
}

export const pathContext = (
  ctx: AdapterFileContext,
  params: ReadonlySet<string>,
  fileOf: PathContext["fileOf"],
): PathContext => ({
  ctx,
  consts: stringConstants(ctx.program()),
  params,
  fileOf,
});

const bindingCache = new WeakMap<Node[], Map<string, number>>();

/**
 * How many bindings other than an import each name of a program has, at any depth: a declarator (also destructured), a
 * parameter, a catch parameter, a function or a class.
 */
function bindingCounts(program: Node[]): Map<string, number> {
  const hit = bindingCache.get(program);
  if (hit) return hit;
  const out = new Map<string, number>();
  const add = (pattern: unknown): void => {
    const names: string[] = [];
    patternNames(pattern, names);
    for (const n of names) out.set(n, (out.get(n) ?? 0) + 1);
  };
  visit(program, (n) => {
    if (n.type === "VariableDeclarator") add(n.id);
    else if (n.type === "CatchClause") add(n.param);
    else if (n.type === "ClassDeclaration" || n.type === "ClassExpression") add(n.id);
    else if (/^(FunctionDeclaration|FunctionExpression|ArrowFunctionExpression)$/.test(n.type)) {
      add(n.id);
      for (const p of nodeArray(n.params)) add(p);
    }
    return undefined;
  });
  bindingCache.set(program, out);
  return out;
}

const envConstCache = new WeakMap<Node[], Set<string>>();

/**
 * The top-level `const`s of a program that hold an environment read (`const base = process.env.API_URL`, also with a
 * development default), judged as the built-in client rules judge them: every alternative is an environment base with
 * no path. A name bound anywhere else in the file is left out, since a use of it may mean the other one.
 */
function envConstants(program: Node[] | null): Set<string> {
  if (!program) return new Set();
  const hit = envConstCache.get(program);
  if (hit) return hit;
  const out = new Set<string>();
  const scope = moduleScope(program);
  for (const [name, n] of bindingCounts(program)) {
    const b = n === 1 ? scope.lookup(name) : null;
    const alts = b?.kind === "const" ? evalUrl(b.init, b.scope) : null;
    if (!alts) continue;
    const texts = urlTexts(alts, true);
    if (texts.length > 0 && texts.every((t) => t.lead === "env" && t.text === "")) out.add(name);
  }
  envConstCache.set(program, out);
  return out;
}

/** Reference to a string constant named `name`, or null when the name is not one. */
function constRef(pc: PathContext, name: string): PathPart | null {
  const local = pc.consts.get(name);
  if (local !== undefined) return local;
  if (!pc.params.has(name) && envConstants(pc.ctx.program()).has(name)) return { name, env: true };
  const imp = pc.ctx.parsed?.imports.find((i) => i.local === name);
  if (!imp) return null;
  const sym = symbolForName(pc.ctx.parsed, pc.ctx.fileId, name, pc.ctx.resolver);
  const s = pc.ctx.parsed?.symbols.find((x) => x.id === sym);
  if (s && s.kind !== "const") return null;
  if (!sym) return { name };
  // The name may mean the file's own binding where it is used, so it is not taken for an environment base.
  const program = pc.ctx.program();
  return program && bindingCounts(program).has(name) ? { name, sym, rebound: true } : { name, sym };
}

const enumCache = new WeakMap<Node[], Map<string, Map<string, string>>>();

/** The members with a string value of each top-level `enum` of a program (exported or not), by enum name. */
function stringEnums(program: Node[] | null): Map<string, Map<string, string>> {
  if (!program) return new Map();
  const hit = enumCache.get(program);
  if (hit) return hit;
  const out = new Map<string, Map<string, string>>();
  for (const st of program) {
    const decl = st.type === "ExportNamedDeclaration" ? unwrap(st.declaration) : st;
    if (!isNode(decl) || decl.type !== "TSEnumDeclaration" || !isNode(decl.id)) continue;
    // Declarations of one name merge into one enum.
    const members = out.get(decl.id.name as string) ?? new Map<string, string>();
    for (const m of nodeArray((decl.body as { members?: unknown } | undefined)?.members)) {
      const id = unwrap(m.id);
      const value = stringValue(m.initializer);
      const name = isNode(id) ? (id.name ?? id.value) : undefined;
      if (typeof name === "string" && value !== null) members.set(name, value);
    }
    out.set(decl.id.name as string, members);
  }
  enumCache.set(program, out);
  return out;
}

/** The text of `Enum.Member`, for an enum of this file or an imported one; null for any other member expression. */
function enumRef(pc: PathContext, e: Node): PathPart | null {
  if (e.type !== "MemberExpression" || e.computed === true) return null;
  const obj = unwrap(e.object);
  const prop = unwrap(e.property);
  if (!isNode(obj) || obj.type !== "Identifier" || !isNode(prop) || prop.type !== "Identifier") return null;
  const name = obj.name as string;
  const member = prop.name as string;
  const program = pc.ctx.program();
  // A parameter or a binding of the same name may be what the use means.
  if (pc.params.has(name) || (program && bindingCounts(program).has(name))) return null;
  let members = stringEnums(program).get(name);
  if (!members && pc.ctx.parsed?.imports.some((i) => i.local === name)) {
    const sym = symbolForName(pc.ctx.parsed, pc.ctx.fileId, name, pc.ctx.resolver);
    const home = sym ? pc.fileOf(fileIdOfSymId(sym) ?? "") : undefined;
    members = home ? stringEnums(home.program()).get(nameOfSymId(sym as string) ?? "") : undefined;
  }
  // A member without a string value (a number, a computed one) is a path we cannot read.
  return members ? (members.get(member) ?? { name: `${name}.${member}` }) : null;
}

/** The path an expression stands for; null when it is not a path (a handler, a number). `more`: other arguments follow. */
export function pathOf(pc: PathContext, arg: unknown, more: boolean): PathExpr | null {
  const v = unwrap(arg);
  const lit = stringValue(v);
  if (lit !== null) return [lit];
  if (!isNode(v)) return null;
  if (v.type === "TemplateLiteral") {
    const out: PathExpr = [];
    const qs = nodeArray(v.quasis);
    const es = nodeArray(v.expressions);
    qs.forEach((q, i) => {
      const cooked = (q.value as { cooked?: unknown } | undefined)?.cooked;
      if (typeof cooked === "string" && cooked) out.push(cooked);
      const e = unwrap(es[i]);
      if (!isNode(e)) return;
      const ref = e.type === "Identifier" ? constRef(pc, e.name as string) : enumRef(pc, e);
      out.push(ref ?? { name: chainName(e) ?? "expr", ...paramFlag(pc, e), ...envFlag(pc, e) });
    });
    return out;
  }
  if (v.type === "Identifier") {
    const name = v.name as string;
    const ref = constRef(pc, name);
    if (ref !== null) return [ref];
    // An unknown identifier before more arguments is a path we cannot read (kept as a placeholder).
    const sym = symbolForName(pc.ctx.parsed, pc.ctx.fileId, name, pc.ctx.resolver);
    if (more && !sym) return [{ name, ...paramFlag(pc, v) }];
  }
  const member = enumRef(pc, v);
  return member === null ? null : [member];
}

const envFlag = (pc: PathContext, e: unknown): { env?: true } =>
  envRead(e) !== null ||
  (isNode(e) &&
    e.type === "Identifier" &&
    !pc.params.has(e.name as string) &&
    envConstants(pc.ctx.program()).has(e.name as string))
    ? { env: true }
    : {};

const paramFlag = (pc: PathContext, e: unknown): { param?: true } =>
  isNode(e) && e.type === "Identifier" && pc.params.has(e.name as string) ? { param: true } : {};

/** The paths an argument stands for: each element of an array, or the one path. */
export function pathsOf(pc: PathContext, arg: unknown): PathExpr[] {
  const v = unwrap(arg);
  if (isNode(v) && v.type === "ArrayExpression") {
    return nodeArray(v.elements)
      .map((e) => pathOf(pc, e, true))
      .filter((p): p is PathExpr => p !== null);
  }
  const p = pathOf(pc, v, true);
  return p ? [p] : [];
}

/** Whether an imported constant (`sym`) holds an environment read. */
export function isEnvConstant(
  sym: string,
  fileOf: (fileId: string) => AdapterFileContext | undefined,
): boolean {
  const file = fileOf(fileIdOfSymId(sym) ?? sym);
  return file ? envConstants(file.program()).has(nameOfSymId(sym) ?? "") : false;
}

export interface ReadPath {
  text: string;
  /** Why a piece could not be read; absent when every piece was. */
  reason?: string;
}

/** Reads pieces to text once every file is known; `fileOf` gives any read file so an imported constant can be found. */
export function makeReader(fileOf: (fileId: string) => AdapterFileContext | undefined) {
  const cache = new Map<string, Map<string, string>>();
  return (pieces: readonly PathExpr[]): { values: string[]; reason?: string } => {
    let reason: string | undefined;
    const values = pieces.map((e) =>
      e
        .map((p) => {
          if (typeof p === "string") return p;
          if (p.sym) {
            const fileId = fileIdOfSymId(p.sym) ?? p.sym;
            let consts = cache.get(fileId);
            if (!consts) {
              consts = stringConstants(fileOf(fileId)?.program() ?? null);
              cache.set(fileId, consts);
            }
            const v = consts.get(nameOfSymId(p.sym) ?? "");
            if (v !== undefined) return v;
          }
          reason ??= p.param ? "path is a function parameter" : "path is not a literal or const string";
          return `{${p.name}}`;
        })
        .join(""),
    );
    return reason ? { values, reason } : { values };
  };
}

export type { AdapterResolver };
