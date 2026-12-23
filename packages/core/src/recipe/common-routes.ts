import {
  type AdapterFileContext,
  type AdapterOutput,
  cmp,
  enclosingSymbol,
  lineOf,
} from "../adapters/framework.js";
import { fileIdOfSymId, fileId as makeFileId, pathOfFileId } from "../ids.js";
import type { ParsedSymbol } from "../types.js";
import {
  type Captured,
  type CommonFacts,
  type CommonMatch,
  commonLanguageOf,
  type ParsedCommon,
} from "./common.js";
import { makeReader, type PathExpr } from "./helpers/const-strings.js";
import {
  type AppDecl,
  composeMountGraph,
  type MiddlewareSite,
  type Mount,
  type Registration,
} from "./helpers/mount-graph.js";
import type { CommonEmit, CommonLanguage, Recipe } from "./schema.js";

/**
 * Scopes, routers, mounts, endpoints and middleware of the common rules (spec section 5, "Common rules"), composed
 * into full paths by `mount-graph`. Also how a name in one file is followed to a function or a router, which the
 * other common passes share. Names are followed only through the file's own declarations, the resolver and the file's
 * imports: nothing is guessed by name across the repository.
 */

type Emit<K extends CommonEmit["kind"]> = Extract<CommonEmit, { kind: K }>;
export type FileOf = (fileId: string) => AdapterFileContext | undefined;

// ---------------------------------------------------------------------------------------------------------
// Symbols

/** The named functions of a file; a Clojure `def` var counts too, since routes are often a var. */
function functionsOf(file: AdapterFileContext): ParsedSymbol[] {
  const clojure = commonLanguageOf(file.path) === "clojure";
  return (file.parsed?.symbols ?? []).filter(
    (s) => s.kind === "function" || s.kind === "method" || (clojure && s.kind === "const"),
  );
}

interface Range {
  start: number;
  end: number;
}

/** Ids of the functions whose body holds `range`, innermost first; with `strict`, not the one that is the range. */
function functionsAround(file: AdapterFileContext, range: Range, strict: boolean): string[] {
  const found: { id: string; size: number }[] = [];
  for (const s of functionsOf(file)) {
    const b = file.parsed?.bodies.get(s.id);
    if (!b || b.start > range.start || range.end > b.end) continue;
    if (strict && b.start === range.start && b.end === range.end) continue;
    found.push({ id: s.id, size: b.end - b.start });
  }
  return found.sort((a, b) => a.size - b.size).map((f) => f.id);
}

/** The function a declaration is: the innermost one that holds its start. */
function declaredFunction(file: AdapterFileContext, decl: Range): string | null {
  return functionsAround(file, { start: decl.start, end: decl.start + 1 }, false)[0] ?? null;
}

const symbolOf = (file: AdapterFileContext, name: string): string | null =>
  file.parsed?.symbols.find((s) => s.name === name)?.id ?? null;

const enclosingType = (file: AdapterFileContext, offset: number): string | null => {
  let best: { name: string; size: number } | null = null;
  for (const s of file.parsed?.symbols ?? []) {
    const b = file.parsed?.bodies.get(s.id);
    if (s.kind === "function" || s.kind === "method" || !b || b.start > offset || offset >= b.end) continue;
    if (!best || b.end - b.start < best.size) best = { name: s.name, size: b.end - b.start };
  }
  return best?.name ?? null;
};

// ---------------------------------------------------------------------------------------------------------
// Modules

const dirOf = (path: string): string => path.slice(0, Math.max(0, path.lastIndexOf("/")));
const join = (...parts: string[]): string => parts.filter((p) => p !== "").join("/");

/** The folder of a file and every folder above it, nearest first; the repo root is "". */
function ancestors(path: string): string[] {
  const out: string[] = [];
  for (let d = dirOf(path); ; d = dirOf(d)) {
    out.push(d);
    if (d === "") return out;
  }
}

/** The files a module path may be, in the order the language looks for them. */
function modulePaths(file: AdapterFileContext, lang: CommonLanguage, spec: string, fileOf: FileOf): string[] {
  const exists = (path: string): boolean => fileOf(makeFileId(file.repo, path)) !== undefined;
  if (lang === "python") {
    const dots = /^\.*/.exec(spec)?.[0].length ?? 0;
    const rest = spec.slice(dots).split(".").join("/");
    let bases = ancestors(file.path);
    if (dots > 0) {
      let base = dirOf(file.path);
      for (let i = 1; i < dots; i++) base = dirOf(base);
      bases = [base];
    }
    return bases.flatMap((b) =>
      rest === "" ? [join(b, "__init__.py")] : [join(b, `${rest}.py`), join(b, rest, "__init__.py")],
    );
  }
  if (lang === "rust") {
    const segments = spec.split(/::|\./).filter(Boolean);
    const stem = file.path.slice(dirOf(file.path).length).replace(/^\//, "").replace(/\.rs$/, "");
    // The folder that holds the submodules of this file.
    let base = ["mod", "lib", "main"].includes(stem) ? dirOf(file.path) : join(dirOf(file.path), stem);
    if (segments[0] === "crate") {
      segments.shift();
      const root = ancestors(file.path).find((d) => exists(join(d, "lib.rs")) || exists(join(d, "main.rs")));
      if (root === undefined) return [];
      base = root;
    } else if (segments[0] === "self") segments.shift();
    else
      while (segments[0] === "super") {
        segments.shift();
        base = dirOf(base);
      }
    if (segments.length === 0) return [join(base, "mod.rs"), join(base, "lib.rs"), join(base, "main.rs")];
    const rest = segments.join("/");
    return [join(base, `${rest}.rs`), join(base, rest, "mod.rs")];
  }
  if (lang === "java") {
    const rest = `${spec.split(".").join("/")}.java`;
    return ancestors(file.path).map((b) => join(b, rest));
  }
  if (lang === "clojure") {
    const rest = spec.replaceAll("-", "_").split(".").join("/");
    return ancestors(file.path).flatMap((b) =>
      [join(b, rest), join(b, "src", rest)].flatMap((p) => [`${p}.clj`, `${p}.cljc`, `${p}.cljs`]),
    );
  }
  return [];
}

function moduleFile(file: AdapterFileContext, spec: string, fileOf: FileOf): AdapterFileContext | undefined {
  const lang = commonLanguageOf(file.path);
  if (!lang || spec === "") return undefined;
  const resolved = file.resolver.resolveSpecifier(file.fileId, spec);
  if (resolved.kind === "file") return fileOf(resolved.fileId);
  for (const path of modulePaths(file, lang, spec, fileOf)) {
    const hit = fileOf(makeFileId(file.repo, path));
    if (hit && hit !== file) return hit;
  }
  return undefined;
}

/** A place a name may lead: a declaration `symbol` of a module file, or the file itself (`symbol` empty). */
interface Target {
  file: AdapterFileContext;
  symbol: string;
}

/** Where a name leads through the file's imports, best first. */
function importTargets(file: AdapterFileContext, name: string, fileOf: FileOf): Target[] {
  const lang = commonLanguageOf(file.path);
  const parts = name.split(lang === "clojure" ? "/" : ".");
  const sep = lang === "rust" ? "::" : ".";
  const out: Target[] = [];
  const add = (spec: string, rest: readonly string[]): void => {
    // Each split of what is left into a module path and a declaration in it, the longest module first.
    for (let k = rest.length; k >= 0; k--) {
      const module = [spec, ...rest.slice(0, k)]
        .filter(Boolean)
        .reduce((a, b) => (a === "" || a.endsWith(".") ? a + b : `${a}${sep}${b}`), "");
      const hit = moduleFile(file, module, fileOf);
      if (hit) out.push({ file: hit, symbol: rest.slice(k).join(".") });
    }
  };
  const [head, ...rest] = parts as [string, ...string[]];
  for (const imp of file.parsed?.imports ?? []) {
    if (imp.local !== head) continue;
    if (imp.imported === "*") add(imp.specifier, rest);
    else {
      add(
        imp.specifier.endsWith(".") ? imp.specifier + imp.imported : `${imp.specifier}${sep}${imp.imported}`,
        rest,
      );
      add(imp.specifier, [imp.imported, ...rest]);
    }
  }
  // A module named in full: `crate::a::b` in Rust, a namespace in Clojure.
  if (out.length === 0 && lang === "rust" && ["crate", "self", "super"].includes(head)) add(head, rest);
  if (out.length === 0 && lang === "clojure" && parts.length === 2 && head.includes(".")) add(head, rest);
  return out;
}

/** The function a name used at `at` refers to, else null. */
export function resolveFunction(
  file: AdapterFileContext,
  name: string,
  at: Range,
  fileOf: FileOf,
): string | null {
  const own = /^(this|self|Self)\.(.+)$/.exec(name);
  const bare = own ? (own[2] as string) : name;
  const type = enclosingType(file, at.start);
  const local = (own ? null : symbolOf(file, bare)) ?? (type ? symbolOf(file, `${type}.${bare}`) : null);
  if (local) return local;
  const target = file.resolver.targetAt?.(file.fileId, at.start, at.end);
  if (target) return target;
  for (const t of importTargets(file, name, fileOf)) {
    const sym = t.symbol === "" ? null : symbolOf(t.file, t.symbol);
    if (sym) return sym;
  }
  return null;
}

export interface Handler {
  handler: string;
  handlerSymbol: string | null;
  handlerSpan?: { start: number; end: number };
}

const symbolName = (id: string): string => id.slice(id.indexOf("#") + 1);

/** The handler a capture names; with no capture, the function the match decorates or is in. */
export function handlerOf(
  file: AdapterFileContext,
  m: CommonMatch,
  capture: Captured | undefined,
  fileOf: FileOf,
): Handler {
  if (!capture) {
    const sym = m.decl ? declaredFunction(file, m.decl) : (functionsAround(file, m, false)[0] ?? null);
    return { handler: sym ? symbolName(sym) : "inline", handlerSymbol: sym };
  }
  if (capture.isFunction()) {
    const sym = enclosingSymbol(file.parsed, file.fileId, capture.start);
    return {
      handler: "inline",
      handlerSymbol: sym,
      handlerSpan: { start: capture.line, end: lineOf(file.source, capture.end - 1) },
    };
  }
  const name = capture.name ?? capture.callee();
  const label = name ?? capture.text;
  return {
    handler: label.length > 80 ? "expression" : label,
    handlerSymbol: name ? resolveFunction(file, name, capture, fileOf) : null,
  };
}

// ---------------------------------------------------------------------------------------------------------
// Paths

/** Why a piece of a path could not be read. */
function unread(file: AdapterFileContext, expr: string, at: number): { name: string; param?: boolean } {
  const inner = functionsAround(file, { start: at, end: at }, false)[0];
  const signature = file.parsed?.symbols.find((s) => s.id === inner)?.signature ?? "";
  const param = /^[A-Za-z_]\w*$/.test(expr) && new RegExp(`\\b${expr}\\b`).test(signature);
  return { name: expr.length > 40 ? "expr" : expr, ...(param ? { param: true } : {}) };
}

/** The path a capture stands for; null when it is not a path (a number, a function). */
function pathOf(file: AdapterFileContext, parsed: ParsedCommon, c: Captured): PathExpr | null {
  if (c.string !== null) return [c.string];
  const constant = (name: string): string | undefined => parsed.constant(name, c.start);
  const template = c.template();
  if (template)
    return template.map((p) =>
      typeof p === "string" ? p : (constant(p.expr) ?? unread(file, p.expr, c.start)),
    );
  if (c.name !== null) return [constant(c.name) ?? unread(file, c.name, c.start)];
  const callee = c.callee();
  return callee ? [unread(file, `${callee}()`, c.start)] : null;
}

/** The paths of a `path`-like emit field: a literal, each element of a list, or the one path. */
function pathsOf(
  file: AdapterFileContext,
  parsed: ParsedCommon,
  m: CommonMatch,
  field: string | undefined,
): PathExpr[] {
  if (field === undefined) return [];
  if (field.startsWith("=")) return [[field.slice(1)]];
  return m.many(field).flatMap((c) => {
    const items = c.items();
    // A list of strings is several paths. A Clojure form such as `(str a b)` is one.
    const list = items.length > 0 && c.callee() === null;
    return (list ? items : [c]).map((x) => pathOf(file, parsed, x)).filter((p): p is PathExpr => p !== null);
  });
}

export const HTTP_METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS", "ALL"]);

/** `GetMapping`, `HttpGet`, `MapGet`, `get`, `:get` and `RequestMethod.GET` are all `GET`; null for anything else. */
export function methodName(raw: string): string | null {
  const last = raw.replace(/^.*(::|\.|\/)/, "").replace(/^:+/, "");
  const word = last.replace(/Mapping$/, "").replace(/^(Http|Map|Method)(?=[A-Z])/, "");
  const up = word.toUpperCase();
  if (up === "REQUEST") return "ALL";
  return /^[A-Z]+$/.test(up) ? up : null;
}

function methodsOf(m: CommonMatch, field: string | undefined): string[] {
  if (field === undefined) return ["ALL"];
  if (field.startsWith("=")) {
    const one = methodName(field.slice(1));
    return one ? [one] : [];
  }
  const found = m.many(field);
  // The optional capture of an `any` rule that did not bind: any method.
  if (found.length === 0) return ["ALL"];
  const names = found.flatMap((c) => {
    const items = c.items();
    return (items.length > 0 ? items : [c]).map((x) => methodName(x.string ?? x.callee() ?? x.text));
  });
  return [...new Set(names.filter((x): x is string => x !== null))];
}

// ---------------------------------------------------------------------------------------------------------
// Routes

interface Model {
  file: AdapterFileContext;
  parsed: ParsedCommon;
  matches: CommonMatch[];
  /** Routers by the range of the match that declares them, and by `<function>\0<name>` ("" at top level). */
  byRange: Map<string, string>;
  byName: Map<string, string>;
  scopes: {
    start: number;
    end: number;
    own: string;
    paths: PathExpr[];
    rule: string;
    /** The source of a mount's child written in place: a registration that is all of it is inside it. */
    inPlace?: boolean;
  }[];
}

/** The most paths one registration gets from lists of prefixes around it. */
const PREFIXES_MAX = 32;

/** Every way to take one path of each list, outermost first. */
const combine = (lists: readonly PathExpr[][]): PathExpr[][] =>
  lists.reduce<PathExpr[][]>(
    (acc, list) => acc.flatMap((a) => list.map((p) => [...a, p])).slice(0, PREFIXES_MAX),
    [[]],
  );

const rangeKey = (r: Range): string => `${r.start}:${r.end}`;
const fileKey = (file: AdapterFileContext): string => `file:${file.fileId}`;
const fnKey = (sym: string): string => `fn:${sym}`;

export function applyCommonRoutes(args: {
  repo: string;
  recipe: Recipe | null;
  files: readonly { file: AdapterFileContext; facts: CommonFacts | undefined }[];
  fileOf: FileOf;
}): AdapterOutput {
  const { recipe, fileOf } = args;
  if (!recipe) return { nodes: [], edges: [] };
  const order = new Map(recipe.rules.map((r, i) => [r.id, i]));
  const models = new Map<string, Model>();
  const apps = new Map<string, AppDecl>();
  const registrations: Registration[] = [];
  const mounts: Mount[] = [];
  const middleware: MiddlewareSite[] = [];

  for (const { file, facts } of args.files) {
    if (!facts || facts.matches.length === 0) continue;
    const matches = [...facts.matches].sort(
      (a, b) =>
        a.start - b.start || a.end - b.end || (order.get(a.rule.id) ?? 0) - (order.get(b.rule.id) ?? 0),
    );
    models.set(file.fileId, {
      file,
      parsed: facts.parsed,
      matches,
      byRange: new Map(),
      byName: new Map(),
      scopes: [],
    });
  }

  const declare = (key: string, file: AdapterFileContext): string => {
    if (!apps.has(key)) apps.set(key, { key, base: [], file });
    return key;
  };

  // Routers and scopes first: the other emits of any file may name them.
  for (const model of models.values()) {
    const { file } = model;
    for (const m of model.matches) {
      const emit = m.rule.emit;
      if (emit.kind === "router") {
        const name = emit.name ? m.one(emit.name) : undefined;
        const scope = functionsAround(file, m, true)[0] ?? "";
        const key = `router:${file.fileId}:${scope}:${name?.name ?? `@${m.start}`}`;
        model.byRange.set(rangeKey(m), key);
        if (name?.name) model.byName.set(`${scope}\0${name.name}`, key);
        if (!apps.has(key)) {
          const base = pathsOf(file, model.parsed, m, emit.base)[0];
          apps.set(key, { key, base: base ? [base] : [], file, rule: m.rule.id });
        }
      } else if (emit.kind === "scope") {
        const paths = pathsOf(file, model.parsed, m, emit.prefix);
        const body = emit.body ? m.one(emit.body) : undefined;
        const range = body ?? m.decl ?? m;
        if (
          paths.length === 0 ||
          model.scopes.some((s) => s.own === rangeKey(m) || (s.start === range.start && s.end === range.end))
        )
          continue;
        model.scopes.push({ start: range.start, end: range.end, own: rangeKey(m), paths, rule: m.rule.id });
      }
    }
    // Outermost first.
    model.scopes.sort((a, b) => a.start - b.start || b.end - a.end);
  }

  /** The prefixes of the scopes around a match. A match is not inside the scope it makes itself. */
  const around = (model: Model, m: CommonMatch): { prefixes: PathExpr[][]; rules: string[] } => {
    const own = rangeKey(m);
    const hit = model.scopes.filter(
      (s) => s.start <= m.start && m.end <= s.end && s.own !== own && (s.inPlace || rangeKey(s) !== own),
    );
    return { prefixes: combine(hit.map((s) => s.paths)), rules: hit.map((s) => s.rule) };
  };

  /** A router of the file that `name` used at `at` is bound to, else one another file declares at top level. */
  const routerNamed = (model: Model, name: string, at: Range): string | null => {
    for (const scope of [...functionsAround(model.file, at, false), ""]) {
      const key = model.byName.get(`${scope}\0${name}`);
      if (key) return key;
    }
    for (const t of importTargets(model.file, name, fileOf)) {
      const key = models.get(t.file.fileId)?.byName.get(`\0${t.symbol}`);
      if (key) return key;
    }
    return null;
  };

  const receiverKey = (model: Model, c: Captured): string | null =>
    model.byRange.get(rangeKey(c)) ?? (c.name ? routerNamed(model, c.name, c) : null);

  /** The implicit router of the innermost named function around the match, else of its file. */
  const implicit = (model: Model, m: CommonMatch): string => {
    const sym = functionsAround(model.file, m.decl ?? m, true)[0];
    return declare(sym ? fnKey(sym) : fileKey(model.file), model.file);
  };

  const childKey = (model: Model, c: Captured): string | null => {
    const inline = model.byRange.get(rangeKey(c));
    if (inline) return inline;
    const name = c.name ?? c.callee();
    if (name) {
      const router = routerNamed(model, name, c);
      if (router) return router;
      const sym = resolveFunction(model.file, name, c, fileOf);
      const home = sym ? fileOf(fileIdOfSymId(sym) ?? "") : undefined;
      if (sym && home) return declare(fnKey(sym), home);
    }
    // A module, by its name or by a string that spells one.
    const module = c.string ?? name;
    if (!module) return null;
    const target =
      c.string !== null
        ? moduleFile(model.file, module, fileOf)
        : importTargets(model.file, module, fileOf).find((t) => t.symbol === "")?.file;
    return target ? declare(fileKey(target), target) : null;
  };

  /** The functions and files that register something: a call of such a function gives its own router. */
  const routed = new Set<string>();
  for (const model of models.values()) {
    for (const m of model.matches) {
      if (!["endpoint", "mount", "middleware", "router"].includes(m.rule.emit.kind)) continue;
      routed.add(fileKey(model.file));
      const sym = functionsAround(model.file, m.decl ?? m, true)[0];
      if (sym) routed.add(fnKey(sym));
      // A function that is itself a route, by a decorator, annotation or attribute on it.
      const own = m.rule.emit.kind === "endpoint" && m.decl ? declaredFunction(model.file, m.decl) : null;
      if (own) routed.add(fnKey(own));
    }
  }
  const isRouter = (key: string): boolean => key.startsWith("router:") || routed.has(key);
  /** The router an argument names: a declared one, a function or var, or a module by its name or a dotted string. */
  const routerGiven = (model: Model, c: Captured): string | null => {
    // A plain word in a string is as likely a name or a path as a module.
    const spelled = c.string?.includes(".") === true;
    const key = c.name !== null || spelled || c.callee() !== null ? childKey(model, c) : null;
    return key && isRouter(key) ? key : null;
  };
  /** `admin().layer(auth)`: the router the chain starts from. */
  const chainStart = (model: Model, c: Captured): string | null => {
    const name = /^([A-Za-z_]\w*(?:(?:::|\.)[A-Za-z_]\w*)*)\(\)\s*\./.exec(c.text)?.[1];
    if (!name) return null;
    const sym = routerNamed(model, name, c) ? null : resolveFunction(model.file, name, c, fileOf);
    const key = sym ? fnKey(sym) : routerNamed(model, name, c);
    if (!key || !isRouter(key)) return null;
    const home = sym ? fileOf(fileIdOfSymId(sym) ?? "") : undefined;
    return home ? declare(key, home) : key;
  };

  // Mounts, so that an endpoint knows whether its own function is mounted.
  const mounted = new Set<string>();
  /** Routers handed to a call (`wrap(inner)`), mounted after every mount that names its child. */
  const handed: { child: string; helper: boolean; mounts: Omit<Mount, "child">[] }[] = [];
  for (const model of models.values()) {
    const claimed = new Set<string>();
    for (const m of model.matches) {
      const emit = m.rule.emit;
      if (emit.kind !== "mount") continue;
      let parent: string | null;
      if (emit.parent) {
        const c = m.one(emit.parent);
        parent = c ? receiverKey(model, c) : null;
      } else parent = implicit(model, m);
      if (!parent) continue;
      const scope = around(model, m);
      const prefix = emit.prefix ? pathsOf(model.file, model.parsed, m, emit.prefix) : [];
      if (emit.prefix && prefix.length === 0) continue;
      // A scope rule written for the mount itself gives the same prefix, so it is not added again; it is credited.
      const own = model.scopes.filter((s) => s.own === rangeKey(m)).map((s) => s.rule);
      const prefixes = scope.prefixes
        .flatMap((outer) => (prefix.length > 0 ? prefix.map((p) => [...outer, p]) : [outer]))
        .slice(0, PREFIXES_MAX);
      const sites = prefixes.map((pieces) => ({
        app: parent,
        ref: true,
        pieces,
        line: m.line,
        file: model.file,
        rule: m.rule.id,
        via: [...scope.rules, ...own],
      }));
      for (const c of m.many(emit.child)) {
        // A child written in place: what is registered inside it is behind the prefix.
        const inPlace = c.name === null && c.string === null && !model.byRange.has(rangeKey(c));
        if (inPlace && prefix.length > 0 && own.length === 0) {
          model.scopes.push({
            start: c.start,
            end: c.end,
            own: rangeKey(m),
            paths: prefix,
            rule: m.rule.id,
            inPlace: true,
          });
          model.scopes.sort((a, b) => a.start - b.start || b.end - a.end);
        }
        let child = childKey(model, c);
        if (inPlace) {
          // A call of a router of the repo keeps the prefix for what it registers itself.
          const own = child !== null && isRouter(child);
          const start = own ? null : chainStart(model, c);
          if (start) child = start;
          else {
            // Each router once, and as a call only when every mention of it is one.
            const given = new Map<string, boolean>();
            for (const a of c.args()) {
              const router = routerGiven(model, a);
              if (router) given.set(router, (given.get(router) ?? true) && a.callee() !== null);
            }
            for (const [router, call] of given)
              handed.push({ child: router, helper: own && call, mounts: sites });
            if (!own) continue;
          }
        }
        const id = `${rangeKey(m)}:${child}`;
        if (!child || child === parent || claimed.has(id)) continue;
        claimed.add(id);
        mounted.add(child);
        for (const site of sites) mounts.push({ ...site, child });
      }
    }
  }

  /** What each router is mounted under. */
  const above = new Map<string, string[]>();
  const hang = (child: string, app: string): void => {
    const apps = above.get(child);
    if (apps) apps.push(app);
    else above.set(child, [app]);
  };
  for (const m of mounts) hang(m.child, m.app);
  /** Whether `key` is `of`, or has it somewhere below: mounting it under `of` would close a circle. */
  const isAbove = (key: string, of: string): boolean => {
    const seen = new Set<string>();
    const stack = [of];
    while (stack.length > 0) {
      const next = stack.pop() as string;
      if (next === key) return true;
      if (seen.has(next)) continue;
      seen.add(next);
      for (const app of above.get(next) ?? []) stack.push(app);
    }
    return false;
  };
  const named = new Set(mounted);
  for (const h of handed) {
    const parent = h.mounts[0]?.app;
    // What a router of the repo is handed as a call, and the code also mounts directly, is a helper it uses.
    if (!parent || (h.helper && named.has(h.child)) || isAbove(h.child, parent)) continue;
    mounted.add(h.child);
    hang(h.child, parent);
    for (const site of h.mounts) mounts.push({ ...site, child: h.child });
  }

  const routerOf = (model: Model, m: CommonMatch, field: string | undefined): string | null => {
    if (field) {
      const c = m.one(field);
      return c ? receiverKey(model, c) : null;
    }
    // A decorated function that something mounts is its own router.
    const own = m.decl ? declaredFunction(model.file, m.decl) : null;
    if (own && mounted.has(fnKey(own))) return declare(fnKey(own), model.file);
    return implicit(model, m);
  };

  for (const model of models.values()) {
    const { file } = model;
    const claimed = new Set<string>();
    for (const m of model.matches) {
      const emit = m.rule.emit as CommonEmit;
      if (emit.kind === "endpoint") {
        const e = emit as Emit<"endpoint">;
        const app = routerOf(model, m, e.receiver);
        if (!app) continue;
        const methods = methodsOf(m, e.method);
        const paths = pathsOf(file, model.parsed, m, e.path);
        if (methods.length === 0 || paths.length === 0) continue;
        const h = handlerOf(file, m, e.handler ? m.one(e.handler) : undefined, fileOf);
        const scope = around(model, m);
        const full = scope.prefixes
          .flatMap((outer) => paths.map((p) => [...outer, p]))
          .slice(0, PREFIXES_MAX);
        for (const pieces of full) {
          const path = JSON.stringify(pieces);
          // The recipe's rule order decides which rule claims the same registration.
          const fresh = methods.filter((x) => !claimed.has(`${rangeKey(m)} ${x} ${path}`));
          if (fresh.length === 0) continue;
          for (const x of fresh) claimed.add(`${rangeKey(m)} ${x} ${path}`);
          registrations.push({
            app,
            ref: true,
            methods: fresh,
            pieces,
            ...h,
            middleware: [],
            line: m.line,
            file,
            rule: m.rule.id,
            via: scope.rules,
            ...(e.data?.adapter ? { adapter: e.data.adapter } : {}),
          });
        }
      } else if (emit.kind === "middleware") {
        const e = emit as Emit<"middleware">;
        const app = routerOf(model, m, e.receiver);
        const handlers = m.many(e.handler);
        const paths = e.path ? pathsOf(file, model.parsed, m, e.path) : [["*"]];
        const path = paths[0];
        if (!app || !path || handlers.length === 0 || claimed.has(`w${rangeKey(m)}`)) continue;
        claimed.add(`w${rangeKey(m)}`);
        const scope = around(model, m);
        const full = scope.prefixes
          .flatMap((outer) => paths.map((p) => [...outer, p]))
          .slice(0, PREFIXES_MAX);
        for (const c of handlers) {
          for (const pieces of full) {
            middleware.push({
              app,
              ref: true,
              pieces,
              label: handlerOf(file, m, c, fileOf).handler,
              line: m.line,
              file,
              rule: m.rule.id,
              via: scope.rules,
              ...(e.data?.adapter ? { adapter: e.data.adapter } : {}),
            });
          }
        }
      }
    }
  }

  const used = new Set(
    [...registrations, ...middleware, ...mounts].map((x) => x.app).concat(mounts.map((x) => x.child)),
  );
  const routersUsed: Record<string, number> = {};
  for (const model of models.values()) {
    for (const m of model.matches) {
      if (m.rule.emit.kind !== "router" || !used.has(model.byRange.get(rangeKey(m)) ?? "")) continue;
      routersUsed[m.rule.id] = (routersUsed[m.rule.id] ?? 0) + 1;
    }
  }

  const out = composeMountGraph({
    repo: args.repo,
    apps,
    registrations: registrations.sort((a, b) =>
      cmp(pathOfFileId(a.file.fileId), pathOfFileId(b.file.fileId)),
    ),
    mounts,
    middleware,
    read: makeReader(fileOf),
  });
  return { nodes: out.nodes, edges: out.edges, routersUsed };
}
