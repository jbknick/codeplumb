import type { SgNode } from "@ast-grep/napi";
import { type AdapterFileContext, enclosingSymbol } from "../adapters/framework.js";
import type { RequestSite } from "./engine.js";
import {
  concatOperands,
  findGoDecl,
  type GoDecl,
  GoDeclIndex,
  type GoFacts,
  type GoRuleMatch,
  goRootOf,
  goStringValue,
  goTypeName,
  isGoFunction,
  isStringLiteral,
  kindOf,
  named,
  namesDeclaredIn,
  rangeKey,
  topLevelConsts,
  unparen,
} from "./go.js";
import { CompletedBudget, RegexRunner } from "./helpers/bounded-regex.js";
import type { PathExpr } from "./helpers/const-strings.js";
import { requestPath } from "./helpers/leading-base.js";
import { ReceiverCheck } from "./helpers/receiver-check.js";
import { runFailure, type TextRun } from "./helpers/text-rules.js";
import type { Recipe } from "./schema.js";
import type { TimedOutRule } from "./timed-out.js";

/**
 * Go `request` rules (spec section 5): the same emit as in TypeScript, read from Go syntax. A site is the node the rule
 * matched; the engine makes no node or edge for it and the client adapter links it to an endpoint (section 9).
 *
 * What a path can be: a string, a `+` chain of strings, constants and values that are not text, `fmt.Sprintf` with
 * a string format, and a package constant. A constant is read when it is a `const` of this file or of another file of
 * the same directory (the same package) whose value is text; a `var`, a constant of another package (`cfg.BaseURL`), a
 * struct field, a call (`os.Getenv("API")`), a parameter and a local value are not text. Nothing is ever read from
 * another package: a path that cannot be read is unreadable, never a wrong path.
 */

const MAX_DEPTH = 6;
const isDigit = (c: string | undefined): boolean => c !== undefined && c >= "0" && c <= "9";
const MAX_NAME = 80;

const dirOf = (path: string): string => path.slice(0, Math.max(0, path.lastIndexOf("/")));
const unknown = (n: SgNode, param = false): PathExpr => [
  { name: n.text().slice(0, MAX_NAME), ...(param ? { param: true as const } : {}) },
];

/** Adds `more` to `out`, joining text next to text. */
function push(out: PathExpr, more: PathExpr): void {
  for (const piece of more) {
    const last = out[out.length - 1];
    if (typeof piece === "string" && typeof last === "string") out[out.length - 1] = last + piece;
    else out.push(piece);
  }
}

/** The pieces of a `fmt.Sprintf` format: text, and one entry per verb (`null`: not readable, such as `%[1]d` or `%*d`). */
export function formatPieces(fmt: string): (string | { verb: string; flagged?: true })[] | null {
  const out: (string | { verb: string; flagged?: true })[] = [];
  let text = "";
  let i = 0;
  while (i < fmt.length) {
    const c = fmt[i] as string;
    if (c !== "%") {
      text += c;
      i++;
      continue;
    }
    i++;
    if (fmt[i] === "%") {
      text += "%";
      i++;
      continue;
    }
    const specStart = i;
    while (i < fmt.length && "-+# 0".includes(fmt[i] as string)) i++;
    while (i < fmt.length && isDigit(fmt[i])) i++;
    if (fmt[i] === ".") {
      i++;
      while (i < fmt.length && isDigit(fmt[i])) i++;
    }
    const verb = fmt[i];
    // An argument index (`%[1]d`), a width taken from an argument (`%*d`), or a format that ends in a bare `%`.
    if (verb === undefined || !/^[A-Za-z]$/.test(verb)) return null;
    if (text) out.push(text);
    text = "";
    // Flags, a width or a precision (`%5s`, `%.2s`, `%-s`) change the text: the argument is not read as it is.
    out.push(i > specStart ? { verb, flagged: true } : { verb });
    i++;
  }
  if (text) out.push(text);
  return out;
}

class Reader {
  private readonly consts = new Map<string, Map<string, SgNode>>();
  private readonly index = new GoDeclIndex();
  private readonly fnNames = new Map<string, Set<string>>();
  constructor(
    private readonly byDir: ReadonlyMap<string, AdapterFileContext[]>,
    private readonly rootOf: (f: AdapterFileContext) => SgNode | null,
  ) {}

  private constsOf(file: AdapterFileContext): Map<string, SgNode> {
    let c = this.consts.get(file.fileId);
    if (!c) {
      const root = this.rootOf(file);
      c = root ? topLevelConsts(root) : new Map();
      this.consts.set(file.fileId, c);
    }
    return c;
  }

  /** The text of a package constant; null when there is none by that name, or its value is not text. */
  private constText(file: AdapterFileContext, name: string, depth: number): string | null {
    if (depth > MAX_DEPTH) return null;
    // The files of the package that declare the name; with build tags, two of them can declare it with different values.
    const declaring = new Map<string, { f: AdapterFileContext; node: SgNode }>();
    for (const f of [file, ...(this.byDir.get(dirOf(file.path)) ?? [])]) {
      const node = this.constsOf(f).get(name);
      if (node) declaring.set(f.fileId, { f, node });
    }
    if (declaring.size !== 1) return null;
    const { f, node } = [...declaring.values()][0] as { f: AdapterFileContext; node: SgNode };
    let out = "";
    for (const op of concatOperands(node)) {
      if (isStringLiteral(op)) {
        const v = goStringValue(op);
        if (v === null) return null;
        out += v;
      } else if (kindOf(op) === "identifier") {
        const v = this.constText(f, op.text(), depth + 1);
        if (v === null) return null;
        out += v;
      } else return null;
    }
    return out;
  }

  /** True when the function around `use` declares `name` anywhere, at any depth: it is a local name, not a package constant. */
  private declaredInFunction(file: AdapterFileContext, use: SgNode, name: string): boolean {
    let top: SgNode | null = null;
    for (let a = use.parent(); a; a = a.parent()) if (isGoFunction(a)) top = a;
    if (!top) return false;
    const key = `${file.fileId}\0${rangeKey(top)}`;
    let names = this.fnNames.get(key);
    if (!names) {
      names = namesDeclaredIn(top);
      this.fnNames.set(key, names);
    }
    return names.has(name);
  }

  /** The nearest declaration of a name used at `use` (see `findGoDecl`), from the indexes of this run. */
  decl(file: AdapterFileContext, use: SgNode, name: string): GoDecl | null {
    return findGoDecl(use, name, this.index, file.fileId);
  }

  /** The pieces an expression stands for: text where it can be read, a named piece where it is not text. */
  parts(file: AdapterFileContext, node: SgNode, depth = 0): PathExpr {
    const out: PathExpr = [];
    for (const op of concatOperands(node)) push(out, this.operand(file, op, depth));
    return out;
  }

  private operand(file: AdapterFileContext, op: SgNode, depth: number): PathExpr {
    if (depth > MAX_DEPTH) return unknown(op);
    const k = kindOf(op);
    if (isStringLiteral(op)) {
      const v = goStringValue(op);
      return v === null ? unknown(op) : [v];
    }
    if (k === "identifier") {
      const name = op.text();
      const decl = this.decl(file, op, name);
      if (decl) return unknown(op, decl.param !== undefined);
      // A name declared anywhere in the enclosing function is not text, even where it is not yet (or no longer) in scope.
      if (this.declaredInFunction(file, op, name)) return unknown(op);
      const v = this.constText(file, name, 0);
      return v === null ? unknown(op) : [v];
    }
    if (k === "call_expression") return this.sprintf(file, op, depth) ?? unknown(op);
    return unknown(op);
  }

  /** `fmt.Sprintf(format, args...)` with a format that is text; null for any other call. */
  private sprintf(file: AdapterFileContext, call: SgNode, depth: number): PathExpr | null {
    const fn = call.field("function");
    if (!fn || kindOf(fn) !== "selector_expression") return null;
    if (fn.field("operand")?.text() !== "fmt" || fn.field("field")?.text() !== "Sprintf") return null;
    const list = call.field("arguments");
    const args = list ? named(list) : [];
    const first = args[0];
    if (!first) return null;
    const fmtParts = this.parts(file, first, depth + 1);
    if (fmtParts.length !== 1 || typeof fmtParts[0] !== "string") return null;
    const pieces = formatPieces(fmtParts[0]);
    if (!pieces) return null;
    const rest = args.slice(1);
    if (rest.some((a) => kindOf(a) === "variadic_argument")) return null;
    if (pieces.filter((p) => typeof p !== "string").length !== rest.length) return null;
    const out: PathExpr = [];
    let i = 0;
    for (const p of pieces) {
      if (typeof p === "string") {
        push(out, [p]);
        continue;
      }
      const arg = rest[i++] as SgNode;
      // A bare `%s` and `%v` of a text value read as that text; every other verb, and any with flags, width or
      // precision (`%5s`, `%.2s`), is a value known at run time.
      if ((p.verb === "s" || p.verb === "v") && !p.flagged) push(out, this.parts(file, arg, depth + 1));
      else push(out, unknown(arg, this.isParam(file, arg)));
    }
    return out;
  }

  private isParam(file: AdapterFileContext, n: SgNode): boolean {
    const x = unparen(n);
    return kindOf(x) === "identifier" && this.decl(file, x, x.text())?.param !== undefined;
  }
}

// ---------------------------------------------------------------------------------------------------------
// Receiver declaration

interface Deps {
  byDir: ReadonlyMap<string, AdapterFileContext[]>;
  rootOf: (f: AdapterFileContext) => SgNode | null;
  /** The nearest declaration of a name (the Reader's, from the indexes of the run). */
  decl: (file: AdapterFileContext, use: SgNode, name: string) => GoDecl | null;
  /** The type declarations of each file (type name to the text of the first declaration), read once per run. */
  typesOf: Map<string, Map<string, string>>;
  /** The result of `typeDeclText` per file and type name. */
  typeText: Map<string, string | null>;
}

function fileTypes(f: AdapterFileContext, deps: Deps): Map<string, string> {
  let m = deps.typesOf.get(f.fileId);
  if (!m) {
    m = new Map();
    const root = deps.rootOf(f);
    if (root)
      for (const d of named(root)) {
        if (kindOf(d) !== "type_declaration") continue;
        for (const s of named(d)) {
          const n = kindOf(s) === "type_spec" ? s.field("name")?.text() : undefined;
          if (n !== undefined && !m.has(n)) m.set(n, d.text());
        }
      }
    deps.typesOf.set(f.fileId, m);
  }
  return m;
}

/** The type declaration `type T ...` of the package (this file, or a file of the same directory). */
function typeDeclText(file: AdapterFileContext, type: string, deps: Deps): string | null {
  const key = `${file.fileId}\0${type}`;
  const cached = deps.typeText.get(key);
  if (cached !== undefined) return cached;
  let out: string | null = null;
  for (const f of [file, ...(deps.byDir.get(dirOf(file.path)) ?? [])]) {
    const t = fileTypes(f, deps).get(type);
    if (t !== undefined) {
      out = t;
      break;
    }
  }
  deps.typeText.set(key, out);
  return out;
}

const insideFunction = (n: SgNode): boolean => {
  for (let a = n.parent(); a; a = a.parent()) if (isGoFunction(a)) return true;
  return false;
};

/** The parameter or receiver declaration of a name used in a function: its text and the node of its type. */
function paramDecl(use: SgNode, name: string): { text: string; type: SgNode | null } | null {
  for (let a = use.parent(); a; a = a.parent()) {
    const k = kindOf(a);
    if (k !== "function_declaration" && k !== "method_declaration" && k !== "func_literal") continue;
    const lists = [a.field("parameters"), k === "method_declaration" ? a.field("receiver") : null];
    for (const list of lists) {
      if (!list) continue;
      for (const p of named(list)) {
        if (!p.fieldChildren("name").some((n) => n.text() === name)) continue;
        return { text: p.text(), type: p.field("type") ?? null };
      }
    }
  }
  return null;
}

/**
 * The declaration text and member name of a receiver, as for a TypeScript one: `x` reads the declaration of `x` (a
 * parameter, the receiver of the method, `x :=`, `var x`), and `x.p` the declaration of `x`, or the struct that
 * `x`'s type names when it is declared in this package (so a field `client *http.Client` is read). Nothing else is
 * read: a receiver of another package (`http.DefaultClient`) has no declaration here.
 */
function receiverDecl(
  file: AdapterFileContext,
  recv: SgNode,
  deps: Deps,
): { text: string; prop: string } | null {
  const r = unparen(recv);
  const declOf = (id: SgNode): { text: string; type: SgNode | null } | null => {
    const name = id.text();
    const d = deps.decl(file, id, name);
    // A name the function declares itself (`c := ...` in a closure) is nearer than a parameter or receiver of the same name outside it.
    const local = d && d.param === undefined && insideFunction(d.ident);
    const p = local ? null : paramDecl(id, name);
    if (p) return p;
    // The statement that declares it: `x := ...` or the `x T = ...` spec of a `var`.
    let stmt = d?.ident.parent() ?? null;
    while (stmt && kindOf(stmt) !== "short_var_declaration" && kindOf(stmt) !== "var_spec")
      stmt = stmt.parent();
    return stmt ? { text: stmt.text(), type: null } : null;
  };
  if (kindOf(r) === "identifier") {
    const d = declOf(r);
    return d ? { text: d.text, prop: r.text() } : null;
  }
  if (kindOf(r) === "selector_expression") {
    const op = r.field("operand");
    const prop = r.field("field")?.text();
    if (!op || !prop || kindOf(op) !== "identifier") return null;
    const d = declOf(op);
    if (!d) return null;
    const type = goTypeName(d.type);
    const decl = type ? typeDeclText(file, type, deps) : null;
    return { text: decl ?? d.text, prop };
  }
  return null;
}

// ---------------------------------------------------------------------------------------------------------
// Methods

/** `"GET"`, `"get"` or `http.MethodGet`; anything else is not readable and gives no method. */
function requestMethod(n: SgNode | undefined): string | null {
  if (!n) return null;
  const x = unparen(n);
  let text: string | null = null;
  if (isStringLiteral(x)) text = goStringValue(x);
  else if (kindOf(x) === "selector_expression") {
    const m = /^Method([A-Z][A-Za-z]*)$/.exec(x.field("field")?.text() ?? "");
    text = m?.[1] ?? null;
  }
  const up = text?.toUpperCase() ?? "";
  return /^[A-Z]+$/.test(up) ? up : null;
}

// ---------------------------------------------------------------------------------------------------------
// Run

export interface GoRequestArgs {
  recipe: Recipe;
  files: readonly { file: AdapterFileContext; facts: GoFacts | undefined }[];
  /** The time that completed receiver checks may use in this index run; shared with the other callers. */
  receiverBudget?: CompletedBudget;
  /** Filled with the calls (rule, file, position) whose receiver the check turned away, for the gate's yield. */
  rejected?: Set<string>;
  /** Filled with the rules skipped for a regex that failed. */
  skipped?: Set<string>;
  /** Filled with those of them that ran out of time. */
  timedOut?: TimedOutRule[];
}

const captureNode = (m: GoRuleMatch, c: string | undefined): SgNode | undefined => {
  if (!c || c.startsWith("=")) return undefined;
  if (c.startsWith("$$$")) return m.node.getMultipleMatches(c.slice(3)).find((x) => x.isNamed());
  return m.node.getMatch(c.slice(1)) ?? undefined;
};

/** The request sites of the Go `request` rules, in file and line order (the order of the TypeScript ones). */
export function goRequestSites(args: GoRequestArgs): RequestSite[] {
  const { recipe } = args;
  if (!args.files.some((f) => f.facts?.matches.some((m) => m.rule.emit.kind === "request"))) return [];
  const byDir = new Map<string, AdapterFileContext[]>();
  for (const { file } of args.files) {
    const list = byDir.get(dirOf(file.path)) ?? [];
    list.push(file);
    byDir.set(dirOf(file.path), list);
  }
  const reader = new Reader(byDir, goRootOf);
  const deps: Deps = {
    byDir,
    rootOf: goRootOf,
    decl: (f, use, name) => reader.decl(f, use, name),
    typesOf: new Map(),
    typeText: new Map(),
  };
  const leadingBase = recipe.helpers.includes("leading-base");
  const ruleIndex = new Map(recipe.rules.map((r, i) => [r.id, i]));
  const sites: RequestSite[] = [];
  const seen = new Set<string>();
  const skipped = args.skipped ?? new Set<string>();
  let runner: RegexRunner | undefined;
  const check = new ReceiverCheck(
    () => (runner ??= new RegexRunner()),
    args.receiverBudget ?? new CompletedBudget(),
  );
  for (const { file, facts } of args.files) {
    if (!facts) continue;
    for (const m of facts.matches) {
      const emit = m.rule.emit;
      if (emit.kind !== "request" || skipped.has(m.rule.id)) continue;
      const start = m.node.range().start.index;
      const key = `${m.rule.id}\0${file.fileId}\0${start}`;
      if (seen.has(key)) continue;
      let prefix = "";
      if (emit.receiver && emit.receiverDecl) {
        const recvNode = captureNode(m, emit.receiver);
        const decl = recvNode ? receiverDecl(file, recvNode, deps) : null;
        if (!decl) {
          args.rejected?.add(key);
          continue;
        }
        // The pattern is the recipe's: it runs in the runner's worker under a time budget.
        const v = check.check(emit.receiverDecl, decl);
        if (v.status === "failed") {
          skipped.add(m.rule.id);
          const why = runFailure(v.result as Extract<TextRun, { ok: false }>, runner as RegexRunner);
          if (v.result.reason === "timeout") args.timedOut?.push({ rule: m.rule.id, why });
          process.stderr.write(`CodePlumb: recipe rule ${m.rule.id} skipped: ${why}\n`);
          continue;
        }
        if (v.status === "none") {
          args.rejected?.add(key);
          continue;
        }
        prefix = v.group ?? "";
      }
      const method = emit.method.startsWith("=")
        ? (emit.method
            .slice(1)
            .toUpperCase()
            .match(/^[A-Z]+$/)?.[0] ?? null)
        : requestMethod(captureNode(m, emit.method));
      const pathNode = captureNode(m, emit.path);
      const written: PathExpr | null = emit.path.startsWith("=")
        ? [emit.path.slice(1)]
        : pathNode
          ? reader.parts(file, pathNode)
          : null;
      const read = written ? requestPath(written, prefix, leadingBase) : null;
      const baseDropped = read?.baseDropped ?? false;
      const paths: PathExpr[] = read ? [read.path] : [];
      seen.add(key);
      const methods = method ? [method] : [];
      const unreadable =
        paths.length === 0 ? "path is not text" : methods.length === 0 ? "method is not readable" : undefined;
      sites.push({
        rule: m.rule.id,
        file: file.path,
        line: m.node.range().start.line + 1,
        start,
        order: ruleIndex.get(m.rule.id) ?? 0,
        caller: enclosingSymbol(file.parsed, file.fileId, start),
        methods,
        paths,
        baseDropped,
        ...(unreadable ? { unreadable } : {}),
      });
    }
  }
  runner?.close();
  return sites;
}
