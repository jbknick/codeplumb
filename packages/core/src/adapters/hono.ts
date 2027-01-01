import {
  endpointId,
  fileIdOfSymId,
  isSymId,
  middlewareId,
  nameOfSymId,
  pathOfFileId,
  symKey,
  symKeyOfId,
} from "../ids.js";
import { chainName, isNode, type Node, nodeArray, unwrap, visit } from "../parse/ast.js";
import { mergePaths, patternMatches } from "../recipe/helpers/mount-graph.js";
import type { EdgeRecord } from "../types.js";
import {
  type Adapter,
  type AdapterFileContext,
  type AdapterNode,
  type ChainCall,
  cmp,
  enclosingSymbol,
  flattenChain,
  hasDependency,
  IdAllocator,
  lineOf,
  methodsOfConst,
  type NameHome,
  nameHome,
  spanOf,
  stringConstants,
  stringValue,
  symbolForName,
  wsName,
} from "./framework.js";
import { patternNames } from "./urlEval.js";

/**
 * Hono routes (https://hono.dev/docs/api/routing, checked 2026-11).
 *
 * Read per file: apps (`const x = new Hono()`, optionally `.basePath('/p')`, in any scope, or an unassigned
 * `new Hono()...` chain), route registrations (`x.get|post|put|patch|delete|options|all(path, ...handlers)`,
 * `x.on(method | methods, path | paths, ...handlers)`, chained `x.get('/a', h).post(h2)` reusing the previous path),
 * mounts (`x.route('/prefix', sub)`) and middleware (`x.use([path,] ...mw)`). The receiver must be an app declared
 * in the file (and visible there: a parameter or a local of the same name is not it) or an import that resolves to one, so `db.select().all()` and `map.get(k)` are never routes. Paths
 * may be string literals, templates or `const` strings (of the file, or imported). Linked across files: a sub-app's
 * routes get every prefix it is mounted under, by following `.route()` mounts through imports.
 *
 * Nodes: `ep:<ws>:<METHOD> <fullPath>` (kind `endpoint`) and `mw:<ws>:<fullPath> <name>` (kind `middleware`), where
 * `<ws>` is the package of the app at the top of the mount chain (the one that serves the URL). Edges: endpoint
 * `handles` the code of its last handler (a named handler's symbol; for an inline handler, the symbol whose body
 * holds it, or the file for module-level code, which is where the call graph puts its calls), and middleware
 * `serves` every endpoint of its app (and the apps mounted below it) whose path its pattern matches.
 */

export { mergePaths, patternMatches };

const HONO_MODULES = new Set(["hono", "hono/tiny", "hono/quick"]);
const METHODS = new Set(["get", "post", "put", "patch", "delete", "options", "all"]);
const CHAIN_METHODS = /\.(?:get|post|put|patch|delete|options|all|on|use|route|basePath)\(/;
const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const chainCallRe = (name: string): RegExp =>
  new RegExp(
    `(?<![\\w$.])${escapeRe(name)}\\s*\\.(?:get|post|put|patch|delete|options|all|on|use|route|basePath)\\(`,
  );

/** A piece of a path: literal text, or a `const` string to read (here or, through `sym`, from the file that defines it). */
type PathPart = string | { name: string; sym?: string };
type PathExpr = PathPart[];

interface Registration {
  app: string;
  /** Registered through a reference to the app (not in its declaration chain), so the app's own base path applies. */
  ref: boolean;
  methods: string[];
  /** `.on(NAMES, ...)` with a name: where the constant is declared, whose methods the link reads (`methods` is empty). */
  methodsFrom?: NameHome;
  /** Pieces joined left to right (chain base, then the route path). */
  pieces: PathExpr[];
  handler: string;
  handlerSymbol: string | null;
  /** Lines of an inline handler (`handles` then points at the code that encloses it, siblings included). */
  handlerSpan?: { start: number; end: number };
  middleware: string[];
  line: number;
}
interface Mount {
  parent: string;
  ref: boolean;
  child: string;
  pieces: PathExpr[];
  line: number;
}
interface Middleware {
  app: string;
  ref: boolean;
  pieces: PathExpr[];
  label: string;
  line: number;
}
interface AppDecl {
  key: string;
  base: PathExpr[];
}
/** A router a file exports under another name: `export { app as usersApi }` or `export const usersApi = app`. */
interface ExportAlias {
  /** `<path>#<exported name>`. */
  name: string;
  /** Key of the app the name stands for. */
  app: string;
}
/** A function of the file and the apps it returns (one level: a `return` of its own body, or an arrow's expression). */
interface Factory {
  /** `<path>#<function name>`. */
  key: string;
  returns: string[];
}
/** A top-level `const` that holds the call of a function, `export const slack = createSlack()`, by name. */
interface ConstCall {
  /** `<path>#<name>`. */
  key: string;
  /** The key is a name the file exports the constant under (`export { made as slack }`), not a name it declares. */
  exported?: true;
  /** The call, as a mount child is written (`CALL_PREFIX` and the function's key). */
  child: string;
}
export interface HonoFacts {
  apps: AppDecl[];
  routes: Registration[];
  mounts: Mount[];
  middleware: Middleware[];
  aliases: ExportAlias[];
  factories: Factory[];
  constCalls: ConstCall[];
}

/** A mount whose child is a call, `root.route("/users", createUsers())`: the child is `CALL_PREFIX` and the function's key. */
const CALL_PREFIX = "call:";
/** A mount whose child is a top-level `const` of the same file that holds a call: `CONST_PREFIX` and its key. */
const CONST_PREFIX = "const:";
const FUNCTION_TYPES = new Set(["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression"]);
const CHAIN_NAMES = new Set(["on", "use", "route", "basePath"]);
/** What a function binds in its own body: parameters, declared names (counted), and the `const` names bound to an app. */
interface FnScope {
  params: Set<string>;
  locals: Map<string, number>;
  apps: Set<string>;
}

/** What a function or block binds a name to: a `new Hono()` app or not, and for a parameter of a named function which. */
interface Binding {
  app: boolean;
  param?: { fn: string; index: number };
}
/** A function or block and the names it binds; `hoisted`: the names declared anywhere in a function's body. */
interface Scope {
  start: number;
  end: number;
  bound: Map<string, Binding>;
  hoisted?: Set<string>;
}

const isFn = (n: unknown): boolean => {
  const v = unwrap(n);
  return isNode(v) && (v.type === "ArrowFunctionExpression" || v.type === "FunctionExpression");
};

function label(n: unknown): string {
  const v = unwrap(n);
  if (isFn(v)) return "inline";
  if (isNode(v) && v.type === "CallExpression") return chainName(v.callee) ?? "expression";
  return chainName(v) ?? "expression";
}

class FileReader {
  readonly facts: HonoFacts = {
    apps: [],
    routes: [],
    mounts: [],
    middleware: [],
    aliases: [],
    factories: [],
    constCalls: [],
  };
  private readonly honoLocals = new Set<string>();
  private readonly declared = new Set<string>();
  /** How many apps of the file bind each name (in any scope); a name bound twice is never read as a returned app. */
  private readonly declCount = new Map<string, number>();
  /** Functions declared at the top level of the file, by name. */
  private readonly functions = new Set<string>();
  /** How many top-level bindings each name has (function, `var`, `let`, `const` or class); more than one is no factory. */
  private readonly bindCount = new Map<string, number>();
  /** Names bound to an app by a statement of the top level of the file. */
  private readonly topApps = new Set<string>();
  /** Names assigned to after their declaration (`x = ...`, `x += ...`, `x++`), in any scope: such a name can change. */
  private readonly mutable = new Set<string>();
  /** Top-level `const` names that hold a call of a function, never assigned again and declared once: name to the call. */
  private readonly constCalls = new Map<string, string>();
  private readonly consts: Map<string, string>;

  constructor(
    private readonly ctx: AdapterFileContext,
    private readonly program: Node[],
  ) {
    for (const i of ctx.parsed?.imports ?? []) {
      if (i.imported === "Hono" && HONO_MODULES.has(i.specifier) && i.local) this.honoLocals.add(i.local);
    }
    this.consts = stringConstants(program);
  }

  private isNewHono(n: unknown): boolean {
    const v = unwrap(n);
    if (!isNode(v) || v.type !== "NewExpression") return false;
    const c = unwrap(v.callee);
    return isNode(c) && c.type === "Identifier" && this.honoLocals.has(c.name as string);
  }

  private key(name: string): string {
    return symKey(this.ctx.path, name);
  }

  /**
   * App key of the identifier `name` used at `offset`: the app the innermost function or block around the use binds, or
   * with no binding around it a top-level app of the file or an import resolving to a top-level symbol. A parameter or
   * a local that is no app is nothing, but for a parameter that is only ever passed the top-level app of its name.
   */
  private refOf(name: string, offset: number): string | null {
    const binding = this.bindingAt(name, offset);
    if (binding) {
      if (binding.app) return this.key(name);
      return binding.param && this.passedAsItself(binding.param, name) ? this.key(name) : null;
    }
    return this.topApps.has(name) ? this.key(name) : this.importKey(name);
  }

  /**
   * Whether the parameter `name` (number `index` of the function `fn`) stands for the top-level app of the same name:
   * `function routes(app) {...}; routes(app)`. Every call of the function in the file must pass that app, and one does.
   * A call that passes on a parameter of the same name is read by the calls of its own function, each function once.
   * Every use of the parameter asks, so the answer is kept.
   */
  private passedAsItself(param: { fn: string; index: number }, name: string): boolean {
    if (!this.topApps.has(name)) return false;
    const asked = `${param.fn}:${param.index}:${name}`;
    let answer = this.passed.get(asked);
    if (answer === undefined) {
      answer = this.readPassed(param, name);
      this.passed.set(asked, answer);
    }
    return answer;
  }

  private readonly passed = new Map<string, boolean>();
  private calls: Map<string, Node[]> | undefined;

  /** The calls of the file by the name of a plain callee, read once. */
  private callsOf(callee: string): Node[] {
    if (!this.calls) {
      const calls = new Map<string, Node[]>();
      visit(this.program, (n) => {
        if (n.type !== "CallExpression") return undefined;
        const c = unwrap(n.callee);
        if (!isNode(c) || c.type !== "Identifier") return undefined;
        const list = calls.get(c.name as string);
        if (list) list.push(n);
        else calls.set(c.name as string, [n]);
        return undefined;
      });
      this.calls = calls;
    }
    return this.calls.get(callee) ?? [];
  }

  private readPassed(param: { fn: string; index: number }, name: string): boolean {
    const todo = [param];
    const seen = new Set([`${param.fn}:${param.index}`]);
    let calls = 0;
    let other = false;
    for (const { fn, index } of todo) {
      if (!this.functions.has(fn)) return false;
      for (const n of this.callsOf(fn)) {
        const arg = unwrap(nodeArray(n.arguments)[index]);
        if (!isNode(arg) || arg.type !== "Identifier" || arg.name !== name) {
          other = true;
          continue;
        }
        const binding = this.bindingAt(name, arg.start);
        if (!binding) calls++;
        else if (binding.param) {
          const key = `${binding.param.fn}:${binding.param.index}`;
          if (!seen.has(key)) todo.push(binding.param);
          seen.add(key);
        } else other = true;
      }
    }
    return calls > 0 && !other;
  }

  /** Key of the top-level symbol an imported name stands for. */
  private importKey(name: string): string | null {
    const imp = this.ctx.parsed?.imports.find((i) => i.local === name);
    if (!imp || imp.imported === "*") return null;
    const sym = symbolForName(this.ctx.parsed, this.ctx.fileId, name, this.ctx.resolver);
    if (sym && isSymId(sym)) return symKeyOfId(sym) ?? null;
    const t = this.ctx.resolver.resolveSpecifier(this.ctx.fileId, imp.specifier);
    return t.kind === "file" ? symKey(pathOfFileId(t.fileId), imp.imported) : null;
  }

  /** Reference to a string constant named `name`, or null when it is not one. */
  private constRef(name: string): PathPart | null {
    const local = this.consts.get(name);
    if (local !== undefined) return local;
    const imp = this.ctx.parsed?.imports.find((i) => i.local === name);
    if (!imp) return null;
    const sym = symbolForName(this.ctx.parsed, this.ctx.fileId, name, this.ctx.resolver);
    const s = this.ctx.parsed?.symbols.find((x) => x.id === sym);
    if (s && s.kind !== "const") return null;
    return sym ? { name, sym } : { name };
  }

  /** The path an argument stands for; null when the argument is not a path (a handler). */
  private pathOf(arg: unknown, more: boolean): PathExpr | null {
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
        const ref = e.type === "Identifier" ? this.constRef(e.name as string) : null;
        out.push(ref ?? `{${chainName(e) ?? "expr"}}`);
      });
      return out;
    }
    if (v.type === "Identifier") {
      const name = v.name as string;
      const ref = this.constRef(name);
      if (ref !== null) return [ref];
      // An unknown identifier before more arguments is a path we cannot read (kept as a placeholder).
      const sym = symbolForName(this.ctx.parsed, this.ctx.fileId, name, this.ctx.resolver);
      if (more && !sym) return [`{${name}}`];
    }
    return null;
  }

  private paths(arg: unknown): PathExpr[] {
    const v = unwrap(arg);
    if (isNode(v) && v.type === "ArrayExpression") {
      return nodeArray(v.elements)
        .map((e) => this.pathOf(e, true))
        .filter((p): p is PathExpr => p !== null);
    }
    const p = this.pathOf(v, true);
    return p ? [p] : [];
  }

  private handlerOf(n: unknown): {
    handler: string;
    handlerSymbol: string | null;
    handlerSpan?: { start: number; end: number };
  } {
    const v = unwrap(n);
    const handler = label(v);
    if (isFn(v) && isNode(v)) {
      return {
        handler,
        handlerSymbol: enclosingSymbol(this.ctx.parsed, this.ctx.fileId, v.start),
        handlerSpan: spanOf(this.ctx.source, v),
      };
    }
    if (isNode(v) && v.type === "Identifier") {
      return {
        handler,
        handlerSymbol: symbolForName(this.ctx.parsed, this.ctx.fileId, v.name as string, this.ctx.resolver),
      };
    }
    return { handler, handlerSymbol: null };
  }

  /** Records the calls of a chain on app `app`, starting from path pieces `base`; returns the base at the end. */
  private chain(app: string, ref: boolean, calls: ChainCall[]): PathExpr[] {
    const base: PathExpr[] = [];
    let cur = base;
    let last: PathExpr | null = null;
    for (const c of calls) {
      const line = lineOf(this.ctx.source, c.node.start);
      if (c.name === "basePath") {
        const p = this.pathOf(c.args[0], true);
        if (p) cur = [...cur, p];
        continue;
      }
      if (METHODS.has(c.name) || c.name === "on") {
        let methods: string[];
        let methodsFrom: NameHome | undefined;
        let rest = c.args;
        if (c.name === "on") {
          const m = unwrap(c.args[0]);
          methods = (isNode(m) && m.type === "ArrayExpression" ? nodeArray(m.elements) : [m])
            .map((x) => stringValue(x))
            .filter((x): x is string => x !== null)
            .map((x) => x.toUpperCase());
          // A name: the methods of the constant it stands for are read at the link (none when it is no list).
          if (isNode(m) && m.type === "Identifier") {
            if (!this.shadowed(m.name as string, m.start))
              methodsFrom = nameHome(this.ctx, m.name as string) ?? undefined;
          }
          rest = c.args.slice(1);
        } else methods = [c.name.toUpperCase()];
        let paths = rest.length > 1 ? this.paths(rest[0]) : [];
        if (paths.length === 0 && rest.length === 1) {
          const p = this.pathOf(rest[0], false);
          if (p) paths = [p];
        }
        let handlers = rest;
        if (paths.length > 0) handlers = rest.slice(1);
        else if (last) paths = [last];
        if (paths.length === 0 || handlers.length === 0 || (methods.length === 0 && !methodsFrom)) continue;
        last = paths[paths.length - 1] ?? null;
        const { handler, handlerSymbol, handlerSpan } = this.handlerOf(handlers[handlers.length - 1]);
        const middleware = handlers.slice(0, -1).map(label);
        for (const p of paths) {
          this.facts.routes.push({
            app,
            ref,
            methods,
            ...(methodsFrom ? { methodsFrom } : {}),
            pieces: [...cur, p],
            handler,
            handlerSymbol,
            ...(handlerSpan ? { handlerSpan } : {}),
            middleware,
            line,
          });
        }
        continue;
      }
      if (c.name === "route") {
        const p = this.pathOf(c.args[0], true);
        const child = this.childRef(c.args[1]);
        if (p && child) this.facts.mounts.push({ parent: app, ref, child, pieces: [...cur, p], line });
        continue;
      }
      if (c.name === "use") {
        let path: PathExpr[] = [["*"]];
        let handlers = c.args;
        const first = c.args.length > 0 ? this.pathOf(c.args[0], c.args.length > 1) : null;
        if (first) {
          path = [first];
          handlers = c.args.slice(1);
        }
        for (const h of handlers) {
          for (const p of path)
            this.facts.middleware.push({ app, ref, pieces: [...cur, p], label: label(h), line });
        }
      }
    }
    return cur;
  }

  private childRef(arg: unknown): string | null {
    const v = unwrap(arg);
    if (!isNode(v)) return null;
    if (v.type === "Identifier") {
      const name = v.name as string;
      // A name a function or block around the mount binds is not the top-level one (`refOf` reads a name bound to an app).
      if (!this.declared.has(name) && this.shadowed(name, v.start)) return null;
      // A top-level `const` that holds a call (`const slack = createSlack()`): the link reads it as that call.
      if (!this.declared.has(name) && this.constCalls.has(name)) return `${CONST_PREFIX}${this.key(name)}`;
      return this.refOf(name, v.start);
    }
    const { base, calls } = flattenChain(v);
    if (calls.length > 0 && this.isNewHono(base)) return this.key(`@${v.start}`);
    return this.callOf(v);
  }

  /** One level of call: `createUsers()` of a function of this file or an import; the link reads what it returns. */
  private callOf(v: Node): string | null {
    const callee = unwrap(v.callee);
    if (v.type === "CallExpression" && isNode(callee) && callee.type === "Identifier") {
      const name = callee.name as string;
      const fn = this.functions.has(name) && !this.declared.has(name) ? this.key(name) : this.importKey(name);
      return fn ? `${CALL_PREFIX}${fn}` : null;
    }
    return null;
  }

  /**
   * The top-level `const` names that hold a call of a function: declared once at the top level (a `let` is no
   * constant), never assigned, not an app. Read after the functions and apps of the file are known.
   */
  private readConstCalls(): void {
    const declared = new Map<string, number>();
    const inits = new Map<string, Node>();
    for (const st of this.program) {
      const d = st.type === "ExportNamedDeclaration" ? unwrap(st.declaration) : st;
      if (!isNode(d)) continue;
      if (d.type === "FunctionDeclaration" && isNode(d.id)) {
        declared.set(d.id.name as string, (declared.get(d.id.name as string) ?? 0) + 1);
      } else if (d.type === "VariableDeclaration") {
        for (const decl of nodeArray(d.declarations)) {
          const id = unwrap(decl.id);
          if (!isNode(id) || id.type !== "Identifier") continue;
          const name = id.name as string;
          declared.set(name, (declared.get(name) ?? 0) + 1);
          const init = unwrap(decl.init);
          if (d.kind === "const" && isNode(init) && init.type === "CallExpression") inits.set(name, init);
        }
      }
    }
    for (const [name, init] of inits) {
      if (declared.get(name) !== 1 || this.mutable.has(name) || this.declared.has(name)) continue;
      const child = this.callOf(init);
      if (child) this.constCalls.set(name, child);
    }
    for (const [name, child] of this.constCalls) this.facts.constCalls.push({ key: this.key(name), child });
  }

  private scopes: Scope[] | undefined;

  /**
   * Whether a function or block around `offset` binds `name` (a parameter, a declaration, a catch parameter): then the
   * name there is not the top-level one. Scopes are read once for the file; a block counts for the whole of itself.
   */
  private shadowed(name: string, offset: number): boolean {
    return this.scopesAt(offset).some((s) => s.bound.has(name) || s.hoisted?.has(name));
  }

  /** What the innermost function or block around `offset` that binds `name` binds it to; undefined when none does. */
  private bindingAt(name: string, offset: number): Binding | undefined {
    let found: Scope | undefined;
    for (const s of this.scopesAt(offset))
      if (s.bound.has(name) && (!found || s.end - s.start <= found.end - found.start)) found = s;
    return found?.bound.get(name);
  }

  private scopesAt(offset: number): Scope[] {
    this.scopes ??= this.readScopes();
    return this.scopes.filter((s) => s.start <= offset && offset < s.end);
  }

  private readScopes(): Scope[] {
    const scopes: Scope[] = [];
    const names = (pattern: unknown, into: Scope["bound"], binding: Binding): void => {
      const out: string[] = [];
      patternNames(pattern, out);
      for (const n of out) into.set(n, binding);
    };
    const isApp = (value: unknown): boolean => {
      const init = unwrap(value);
      return this.isNewHono(init) || this.isNewHono(flattenChain(init).base);
    };
    const declares = (st: unknown, into: Scope["bound"]): void => {
      let d = unwrap(st);
      if (isNode(d) && d.type === "ExportNamedDeclaration") d = unwrap(d.declaration);
      if (!isNode(d)) return;
      if (d.type === "VariableDeclaration") {
        for (const x of nodeArray(d.declarations)) names(x.id, into, { app: isApp(x.init) });
      } else if ((d.type === "FunctionDeclaration" || d.type === "ClassDeclaration") && isNode(d.id))
        into.set(d.id.name as string, { app: false });
    };
    // A `var` of an inner block belongs to the whole function (or file) around it.
    const hoistVars = (from: unknown, into: Scope["bound"]): void => {
      visit(from, (n) => {
        if (FUNCTION_TYPES.has(n.type) || n.type === "TSModuleDeclaration") return false;
        if (n.type !== "VariableDeclaration" || n.kind !== "var") return undefined;
        for (const x of nodeArray(n.declarations)) {
          const app = isApp(x.init);
          const out: string[] = [];
          patternNames(x.id, out);
          for (const name of out) if (app || !into.has(name)) into.set(name, { app });
        }
        return undefined;
      });
    };
    // The name a function is declared or bound under, for a call of it in the file.
    const named = new Map<Node, string>();
    visit(this.program, (n) => {
      const bound = new Map<string, Binding>();
      let hoisted: Set<string> | undefined;
      if (n.type === "VariableDeclarator") {
        const id = unwrap(n.id);
        const init = unwrap(n.init);
        if (isNode(id) && id.type === "Identifier" && isNode(init)) named.set(init, id.name as string);
        return undefined;
      }
      if (FUNCTION_TYPES.has(n.type)) {
        const fn = n.type === "FunctionDeclaration" && isNode(n.id) ? (n.id.name as string) : named.get(n);
        nodeArray(n.params).forEach((p, index) => {
          // Only a parameter that is a plain name holds what the call passes.
          const plain = p.type !== "ObjectPattern" && p.type !== "ArrayPattern" && p.type !== "RestElement";
          names(p, bound, { app: false, ...(fn && plain ? { param: { fn, index } } : {}) });
        });
        hoistVars(n.body, bound);
        hoisted = new Set(this.scopeOf(n).locals.keys());
      } else if (n.type === "BlockStatement" || n.type === "StaticBlock" || n.type === "TSModuleBlock") {
        for (const st of nodeArray(n.body)) declares(st, bound);
      } else if (n.type === "CatchClause") {
        names(n.param, bound, { app: false });
      } else if (n.type === "ForStatement") {
        declares(n.init, bound);
      } else if (n.type === "ForInStatement" || n.type === "ForOfStatement") {
        declares(n.left, bound);
      } else if (n.type === "SwitchStatement") {
        for (const c of nodeArray(n.cases)) for (const st of nodeArray(c.consequent)) declares(st, bound);
      } else return undefined;
      if (bound.size > 0 || hoisted?.size)
        scopes.push({ start: n.start, end: n.end, bound, ...(hoisted ? { hoisted } : {}) });
      return undefined;
    });
    // A top-level statement that is no declaration can still hold a top-level `var`.
    const top = new Map<string, Binding>();
    for (const st of this.program)
      if (st.type !== "VariableDeclaration" && st.type !== "ExportNamedDeclaration") hoistVars(st, top);
    for (const [name, binding] of top) if (!binding.app) top.delete(name);
    if (top.size > 0) scopes.push({ start: 0, end: Number.MAX_SAFE_INTEGER, bound: top });
    return scopes;
  }

  /** The one top-level app of a name: bound once in the file and never assigned again. */
  private topApp(name: string): string | null {
    return this.topApps.has(name) && this.declCount.get(name) === 1 && !this.mutable.has(name)
      ? this.key(name)
      : null;
  }

  /**
   * The app a returned expression is. A name is the app only when nothing else could be meant: not a parameter of
   * the function; a name the function declares is its own app only when it is the one binding of that name in the
   * function and the one app of that name in the file; a name it does not declare is the file's one top-level app
   * of that name, or an import. A chain on `new Hono()` is an app of its own.
   */
  private returnedApp(expr: unknown, scope: FnScope): string | null {
    const v = unwrap(expr);
    if (!isNode(v)) return null;
    const { base, calls } = flattenChain(v);
    if (calls.length > 0 && this.isNewHono(base)) return this.key(`@${v.start}`);
    let id: unknown = v;
    if (
      calls.length > 0 &&
      isNode(base) &&
      calls.every((c) => METHODS.has(c.name) || CHAIN_NAMES.has(c.name))
    )
      id = base;
    if (!isNode(id) || id.type !== "Identifier") return null;
    const name = id.name as string;
    if (scope.params.has(name)) return null;
    const local = scope.locals.get(name) ?? 0;
    if (local > 0) {
      return local === 1 && scope.apps.has(name) && this.declCount.get(name) === 1 && !this.mutable.has(name)
        ? this.key(name)
        : null;
    }
    if (this.declared.has(name)) return this.topApp(name);
    return this.importKey(name);
  }

  /** The names a function binds in its own body (not in a function inside it), and which of them are apps. */
  private scopeOf(fn: Node): FnScope {
    const scope: FnScope = { params: new Set(), locals: new Map(), apps: new Set() };
    const names = (pattern: unknown, into: (n: string) => void): void => {
      const out: string[] = [];
      patternNames(pattern, out);
      for (const n of out) into(n);
    };
    for (const p of nodeArray(fn.params)) names(p, (n) => scope.params.add(n));
    const local = (n: string): void => void scope.locals.set(n, (scope.locals.get(n) ?? 0) + 1);
    visit(fn.body, (n) => {
      if (FUNCTION_TYPES.has(n.type)) {
        if (n.type === "FunctionDeclaration" && isNode(n.id)) local(n.id.name as string);
        return false;
      }
      if (n.type === "ClassDeclaration" && isNode(n.id)) local(n.id.name as string);
      if (n.type === "CatchClause") names(n.param, (x) => scope.params.add(x));
      if (n.type === "VariableDeclaration") {
        for (const d of nodeArray(n.declarations)) {
          names(d.id, local);
          const id = unwrap(d.id);
          const init = unwrap(d.init);
          const { base } = flattenChain(init);
          if (isNode(id) && id.type === "Identifier" && (this.isNewHono(init) || this.isNewHono(base)))
            scope.apps.add(id.name as string);
        }
      }
      return undefined;
    });
    return scope;
  }

  /** The apps a function returns, from the `return`s of its own body (not of a function inside it) or its expression body. */
  private factoryOf(name: string, fn: Node): Factory {
    const returns = new Set<string>();
    if ((this.bindCount.get(name) ?? 0) > 1) return { key: this.key(name), returns: [] };
    const scope = this.scopeOf(fn);
    const body = unwrap(fn.body);
    if (isNode(body) && body.type !== "BlockStatement") {
      const k = this.returnedApp(body, scope);
      if (k) returns.add(k);
    } else {
      visit(body, (n) => {
        if (FUNCTION_TYPES.has(n.type)) return false;
        if (n.type === "ReturnStatement") {
          const k = this.returnedApp(n.argument, scope);
          if (k) returns.add(k);
        }
        return undefined;
      });
    }
    return { key: this.key(name), returns: [...returns].sort(cmp) };
  }

  /** Top-level exports of one name for another and the functions of the file, read after the apps are known. */
  private readTopLevel(): void {
    const fnOf = (v: unknown): Node | null => {
      const x = unwrap(v);
      return isNode(x) && (x.type === "ArrowFunctionExpression" || x.type === "FunctionExpression")
        ? x
        : null;
    };
    const declarations = (d: unknown, exported: boolean): void => {
      if (!isNode(d)) return;
      if (d.type === "FunctionDeclaration" && isNode(d.id)) {
        this.facts.factories.push(this.factoryOf(d.id.name as string, d));
      } else if (d.type === "VariableDeclaration") {
        for (const decl of nodeArray(d.declarations)) {
          const id = unwrap(decl.id);
          if (!isNode(id) || id.type !== "Identifier") continue;
          const name = id.name as string;
          const fn = fnOf(decl.init);
          if (fn) this.facts.factories.push(this.factoryOf(name, fn));
          const init = unwrap(decl.init);
          if (exported && isNode(init) && init.type === "Identifier" && this.topApp(init.name as string)) {
            this.facts.aliases.push({ name: this.key(name), app: this.key(init.name as string) });
          }
        }
      }
    };
    for (const st of this.program) {
      if (st.type === "ExportDefaultDeclaration") {
        const d = unwrap(st.declaration);
        const child =
          isNode(d) && d.type === "Identifier" ? this.constCalls.get(d.name as string) : undefined;
        if (child) this.facts.constCalls.push({ key: this.key("default"), child, exported: true });
        // `const route = new Hono(); export default route`: an importer of the default mounts that router.
        else if (isNode(d) && d.type === "Identifier" && this.topApp(d.name as string))
          this.facts.aliases.push({ name: this.key("default"), app: this.key(d.name as string) });
        continue;
      }
      if (st.type === "ExportNamedDeclaration") {
        declarations(st.declaration, true);
        if (st.source) continue;
        for (const sp of nodeArray(st.specifiers)) {
          const local = unwrap(sp.local);
          const exported = unwrap(sp.exported);
          if (!isNode(local) || !isNode(exported)) continue;
          const from = (local.name ?? local.value) as string;
          const as = (exported.name ?? exported.value) as string;
          if (from !== as && this.topApp(from))
            this.facts.aliases.push({ name: this.key(as), app: this.key(from) });
          const child = from !== as ? this.constCalls.get(from) : undefined;
          if (child) this.facts.constCalls.push({ key: this.key(as), child, exported: true });
        }
      } else declarations(st, false);
    }
  }

  read(): HonoFacts {
    // Pass 1: every name bound to a `new Hono()` chain, in any scope, and the functions of the top level.
    visit(this.program, (n) => {
      if (n.type !== "VariableDeclarator") return undefined;
      const id = unwrap(n.id);
      if (!isNode(id) || id.type !== "Identifier") return undefined;
      const init = unwrap(n.init);
      const { base } = flattenChain(init);
      if (this.isNewHono(init) || this.isNewHono(base)) {
        const name = id.name as string;
        this.declared.add(name);
        this.declCount.set(name, (this.declCount.get(name) ?? 0) + 1);
      }
      return undefined;
    });
    for (const st of this.program) {
      const d = unwrap(
        st.type === "ExportNamedDeclaration" || st.type === "ExportDefaultDeclaration" ? st.declaration : st,
      );
      if (!isNode(d)) continue;
      const ids =
        d.type === "VariableDeclaration"
          ? nodeArray(d.declarations).map((x) => unwrap(x.id))
          : d.type === "FunctionDeclaration" || d.type === "ClassDeclaration"
            ? [d.id]
            : [];
      for (const id of ids)
        if (isNode(id) && typeof id.name === "string")
          this.bindCount.set(id.name, (this.bindCount.get(id.name) ?? 0) + 1);
    }
    visit(this.program, (n) => {
      const bind = (target: unknown): void => {
        visit(target, (x) => {
          if (x.type === "Identifier") this.mutable.add(x.name as string);
          return undefined;
        });
      };
      if (n.type === "AssignmentExpression") bind(n.left);
      if (n.type === "UpdateExpression") bind(n.argument);
      return undefined;
    });
    for (const st of this.program) {
      const d = st.type === "ExportNamedDeclaration" ? unwrap(st.declaration) : st;
      if (isNode(d) && d.type === "FunctionDeclaration" && isNode(d.id))
        this.functions.add(d.id.name as string);
      if (isNode(d) && d.type === "VariableDeclaration") {
        for (const decl of nodeArray(d.declarations)) {
          const id = unwrap(decl.id);
          const init = unwrap(decl.init);
          if (isNode(id) && id.type === "Identifier" && isNode(init) && FUNCTION_TYPES.has(init.type))
            this.functions.add(id.name as string);
          if (
            isNode(id) &&
            id.type === "Identifier" &&
            (this.isNewHono(init) || this.isNewHono(flattenChain(init).base))
          )
            this.topApps.add(id.name as string);
        }
      }
    }
    this.readConstCalls();
    this.readTopLevel();
    // Pass 2: chains, in source order.
    const onNode = (n: Node): boolean | undefined => {
      if (n.type === "VariableDeclarator") {
        const id = unwrap(n.id);
        const init = unwrap(n.init);
        const isApp = this.isNewHono(init) || this.isNewHono(flattenChain(init).base);
        if (isNode(id) && id.type === "Identifier" && isApp) {
          const name = id.name as string;
          const calls = this.isNewHono(init) ? [] : flattenChain(init).calls;
          const base = this.chain(this.key(name), false, calls);
          this.facts.apps.push({ key: this.key(name), base });
          this.visitArgs(calls, onNode);
          return false;
        }
        return undefined;
      }
      if (n.type === "ExportDefaultDeclaration") {
        const d = unwrap(n.declaration);
        const { base, calls } = flattenChain(d);
        if (this.isNewHono(d) || (calls.length > 0 && this.isNewHono(base))) {
          const b = this.chain(this.key("default"), false, calls);
          this.facts.apps.push({ key: this.key("default"), base: b });
          this.visitArgs(calls, onNode);
          return false;
        }
        return undefined;
      }
      if (n.type !== "CallExpression") return undefined;
      const { base, calls } = flattenChain(n);
      if (calls.length === 0) return undefined;
      let app: string | null = null;
      if (isNode(base) && base.type === "Identifier") {
        app = this.refOf(base.name as string, base.start);
      } else if (this.isNewHono(base)) {
        app = this.key(`@${n.start}`);
        const b = this.chain(app, false, calls);
        this.facts.apps.push({ key: app, base: b });
        this.visitArgs(calls, onNode);
        return false;
      }
      if (!app) return undefined;
      this.chain(app, true, calls);
      this.visitArgs(calls, onNode);
      return false;
    };
    visit(this.program, onNode);
    return this.facts;
  }

  private visitArgs(calls: ChainCall[], cb: (n: Node) => boolean | undefined): void {
    for (const c of calls) visit(c.args, cb);
  }
}

export const honoAdapter: Adapter<HonoFacts> = {
  id: "hono",
  appliesTo: (ws) => hasDependency(ws, ["hono"]),
  // A file that imports hono, or calls a route method on an imported binding (routes added to an app from another file).
  mayMatch: (file) => {
    const imports = file.parsed?.imports ?? [];
    if (imports.some((i) => HONO_MODULES.has(i.specifier))) return true;
    // A file that holds the call of an imported function in a constant (`export const a = make()`) may hold a router.
    for (const m of file.source.matchAll(
      /^(?:export\s+)?const\s+[\w$]+\s*(?::[^=\n]+)?=\s*([\w$]+)\s*\(/gm,
    )) {
      if (imports.some((i) => i.local === m[1] && !i.typeOnly && i.imported !== "*")) return true;
    }
    if (!CHAIN_METHODS.test(file.source)) return false;
    return imports.some(
      (i) =>
        i.local !== "" &&
        !i.typeOnly &&
        file.source.includes(`${i.local}.`) &&
        chainCallRe(i.local).test(file.source),
    );
  },
  extract(ctx) {
    const program = ctx.program();
    if (!program) return {};
    return { facts: new FileReader(ctx, program).read() };
  },
  link(ctx) {
    const fileOfKey = new Map<string, AdapterFileContext>();
    const apps = new Map<string, AppDecl>();
    const routes: { r: Registration; file: AdapterFileContext }[] = [];
    const mws: { m: Middleware; file: AdapterFileContext }[] = [];
    const parents = new Map<string, Mount[]>();
    const exportedAs = new Map<string, string>();
    const returned = new Map<string, string[]>();
    const constCalls = new Map<string, string>();
    // The names a file exports a constant under are looked up only for an import from it, never for a name of the file.
    const exportedCalls = new Map<string, string>();
    const mounts: Mount[] = [];
    for (const { file, facts } of ctx.files) {
      if (!facts) continue;
      for (const a of facts.apps) {
        if (apps.has(a.key)) continue;
        apps.set(a.key, a);
        fileOfKey.set(a.key, file);
      }
      for (const r of facts.routes) routes.push({ r, file });
      for (const m of facts.middleware) mws.push({ m, file });
      for (const a of facts.aliases) exportedAs.set(a.name, a.app);
      for (const f of facts.factories) returned.set(f.key, f.returns);
      for (const c of facts.constCalls) (c.exported ? exportedCalls : constCalls).set(c.key, c.child);
      mounts.push(...facts.mounts);
    }
    /**
     * The app a mount's child stands for. A name a file exports another app under is that app, and a call is the one
     * app its function returns; a call whose function returns none, or two different ones, is no app, so the mount is
     * dropped and what is below the child keeps the path it has on its own.
     */
    const childApp = (child: string): string | null => {
      // A name that holds the call of a function is that call (it is no router of its own, and no alias of one).
      if (child.startsWith(CONST_PREFIX)) {
        const held = constCalls.get(child.slice(CONST_PREFIX.length));
        return held ? childApp(held) : null;
      }
      const held = exportedCalls.get(child) ?? constCalls.get(child);
      if (held && !apps.has(child) && !exportedAs.has(child)) return childApp(held);
      if (child.startsWith(CALL_PREFIX)) {
        const keys = new Set(
          (returned.get(child.slice(CALL_PREFIX.length)) ?? [])
            .map((k) => exportedAs.get(k) ?? k)
            .filter((k) => apps.has(k)),
        );
        return keys.size === 1 ? ([...keys][0] ?? null) : null;
      }
      const target = exportedAs.get(child);
      return target && !apps.has(child) && apps.has(target) ? target : child;
    };
    for (const m of mounts) {
      const child = childApp(m.child);
      // A factory mounted inside itself (its own call under its own router) is not followed.
      if (
        child &&
        (m.child.startsWith(CALL_PREFIX) || m.child.startsWith(CONST_PREFIX) || constCalls.has(m.child)) &&
        child === m.parent
      )
        continue;
      if (child) parents.set(child, [...(parents.get(child) ?? []), m]);
    }

    const constCache = new Map<string, Map<string, string>>();
    const readPart = (p: PathPart): string => {
      if (typeof p === "string") return p;
      if (p.sym) {
        const fileId = fileIdOfSymId(p.sym) ?? p.sym;
        let consts = constCache.get(fileId);
        if (!consts) {
          consts = stringConstants(ctx.file(fileId)?.program() ?? null);
          constCache.set(fileId, consts);
        }
        const v = consts.get(nameOfSymId(p.sym) ?? "");
        if (v !== undefined) return v;
      }
      return `{${p.name}}`;
    };
    const readPieces = (pieces: PathExpr[]): string[] => pieces.map((e) => e.map(readPart).join(""));
    /** A fact's own path pieces, behind its app's base path when it was registered through a reference. */
    const own = (f: { app: string; ref: boolean; pieces: PathExpr[] }): string[] =>
      readPieces(f.ref ? [...(apps.get(f.app)?.base ?? []), ...f.pieces] : f.pieces);

    /** Every way an app is reached: the app at the top, the prefix, and the chain of app keys from the top down. */
    interface Reach {
      root: string;
      prefix: string[];
      chain: string[];
    }
    const memo = new Map<string, Reach[]>();
    const reach = (key: string, stack: string[]): Reach[] => {
      const hit = memo.get(key);
      if (hit) return hit;
      const ups = (parents.get(key) ?? []).filter((m) => apps.has(m.parent) && !stack.includes(m.parent));
      let out: Reach[];
      if (ups.length === 0) out = [{ root: key, prefix: [], chain: [key] }];
      else {
        out = [];
        for (const m of ups) {
          for (const r of reach(m.parent, [...stack, key])) {
            out.push({
              root: r.root,
              prefix: [...r.prefix, ...own({ app: m.parent, ref: m.ref, pieces: m.pieces })],
              chain: [...r.chain, key],
            });
          }
        }
      }
      if (stack.length === 0) memo.set(key, out);
      return out;
    };

    const nodes: AdapterNode[] = [];
    const edges: EdgeRecord[] = [];
    const ids = new Map<string, IdAllocator>();
    const alloc = (ws: string): IdAllocator => {
      let a = ids.get(ws);
      if (!a) {
        a = new IdAllocator();
        ids.set(ws, a);
      }
      return a;
    };
    const wsOfRoot = (root: string, fallback: AdapterFileContext): string =>
      (fileOfKey.get(root) ?? fallback).ws.id;

    interface Ep {
      id: string;
      path: string;
      chain: string[];
    }
    const eps: Ep[] = [];
    for (const { r, file } of routes) {
      if (!apps.has(r.app)) continue;
      for (const rc of reach(r.app, [])) {
        const ws = wsOfRoot(rc.root, file);
        const local = own(r);
        const full = mergePaths([...rc.prefix, ...local]);
        const methods = r.methodsFrom ? (methodsOfConst(r.methodsFrom, ctx.file) ?? []) : r.methods;
        for (const method of methods) {
          const id = alloc(ws).take(endpointId(ctx.repo, wsName(ws), `${method} ${full}`));
          nodes.push({
            id,
            kind: "endpoint",
            ws,
            label: `${method} ${full}`,
            fileId: file.fileId,
            data: {
              adapter: "hono",
              method,
              path: full,
              routePath: mergePaths(local),
              app: r.app,
              handler: r.handler,
              ...(r.handlerSpan ? { handlerSpan: r.handlerSpan } : {}),
              ...(r.middleware.length > 0 ? { middleware: r.middleware } : {}),
              file: file.path,
              line: r.line,
            },
          });
          eps.push({ id, path: full, chain: rc.chain });
          if (r.handlerSymbol) {
            edges.push({
              src: id,
              dst: r.handlerSymbol,
              kind: "handles",
              confidence: "high",
              count: 1,
              evidence: [`${file.path}:${r.line}`],
              fileId: file.fileId,
            });
          }
        }
      }
    }

    for (const { m, file } of mws) {
      if (!apps.has(m.app)) continue;
      for (const rc of reach(m.app, [])) {
        const ws = wsOfRoot(rc.root, file);
        const pattern = mergePaths([...rc.prefix, ...own(m)]);
        const id = alloc(ws).take(middlewareId(ctx.repo, wsName(ws), `${pattern} ${m.label}`));
        nodes.push({
          id,
          kind: "middleware",
          ws,
          label: `${m.label} ${pattern}`,
          fileId: file.fileId,
          data: { adapter: "hono", path: pattern, name: m.label, app: m.app, file: file.path, line: m.line },
        });
        const prefixLen = rc.chain.length;
        for (const ep of eps) {
          if (ep.chain.length < prefixLen) continue;
          if (rc.chain.some((k, i) => ep.chain[i] !== k)) continue;
          if (!patternMatches(pattern, ep.path)) continue;
          edges.push({
            src: id,
            dst: ep.id,
            kind: "serves",
            confidence: "high",
            count: 1,
            evidence: [`${file.path}:${m.line}`],
            fileId: file.fileId,
          });
        }
      }
    }
    nodes.sort((a, b) => cmp(a.id, b.id));
    return { nodes, edges };
  },
};
