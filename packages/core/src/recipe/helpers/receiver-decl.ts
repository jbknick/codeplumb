import type { SgNode } from "@ast-grep/napi";
import { type AdapterFileContext, symbolForName } from "../../adapters/framework.js";
import { fileIdOfSymId, nameOfSymId } from "../../ids.js";

/**
 * The declaration of a receiver, as text, for the rules whose `receiverDecl` regexes read it (a `read`, a `write` or a
 * `request` emit). The text is the statement or parameter that declares the receiver's name nearest before the use
 * among the functions and blocks around it, else the one of the file it is imported from; for `this.p` it is the
 * enclosing class.
 */

const kindOf = (n: SgNode): string => String(n.kind());
const named = (n: SgNode): SgNode[] => n.children().filter((c) => c.isNamed() && kindOf(c) !== "comment");

export const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export function unparen(n: SgNode): SgNode {
  let x = n;
  while (kindOf(x) === "parenthesized_expression" || kindOf(x) === "non_null_expression") {
    const k = named(x)[0];
    if (!k) break;
    x = k;
  }
  return x;
}

/** What the lookup needs from the engine: the syntax tree of a file and any read file by id. */
export interface ReceiverDeclDeps {
  rootOf: (file: AdapterFileContext) => SgNode | null;
  fileOf: (fileId: string) => AdapterFileContext | undefined;
}

/** A node that a parameter belongs to: the parameter is visible inside it and nowhere else. */
const FUNCTION_KINDS = new Set([
  "function_declaration",
  "function_expression",
  "function",
  "generator_function",
  "generator_function_declaration",
  "arrow_function",
  "method_definition",
  "function_signature",
  "method_signature",
  "abstract_method_signature",
  "call_signature",
  "construct_signature",
  "function_type",
  "constructor_type",
]);
/** A node that a `let` or `const` declared directly in it belongs to. */
const BLOCK_KINDS = new Set([
  "statement_block",
  "for_statement",
  "for_in_statement",
  "switch_body",
  "class_static_block",
]);

/** One declaration of a name: where it starts, and the part of the file that can see it. */
interface Decl {
  start: number;
  /** The range of the enclosing function or block; the whole file for a top-level declaration. */
  scopeStart: number;
  scopeEnd: number;
  node: SgNode;
  text?: string;
}

const enclosing = (n: SgNode, kinds: ReadonlySet<string>): SgNode | null => {
  for (let a = n.parent(); a; a = a.parent()) if (kinds.has(kindOf(a))) return a;
  return null;
};

/**
 * The declarations of one file by name, read once: a parameter, a `let`, `const` or `var` with a plain name, the
 * variable of a `for ... of`, a `catch` parameter. A destructured name is not a declaration here (as before).
 */
class FileDecls {
  private readonly byName = new Map<string, Decl[]>();
  /** The result of following an imported name to its declaration, by name. */
  readonly imported = new Map<string, string | null>();

  constructor(root: SgNode) {
    const add = (name: SgNode | null | undefined, node: SgNode, scope: SgNode | null): void => {
      if (!name || kindOf(name) !== "identifier") return;
      const r = scope?.range();
      const d: Decl = {
        start: node.range().start.index,
        scopeStart: r ? r.start.index : 0,
        scopeEnd: r ? r.end.index : Number.POSITIVE_INFINITY,
        node,
      };
      const list = this.byName.get(name.text());
      if (list) list.push(d);
      else this.byName.set(name.text(), [d]);
    };
    const found = root.findAll({
      rule: {
        any: [
          { kind: "required_parameter" },
          { kind: "optional_parameter" },
          { kind: "variable_declarator" },
          { kind: "arrow_function" },
          { kind: "for_in_statement" },
          { kind: "catch_clause" },
        ],
      },
    });
    for (const n of found) {
      const k = kindOf(n);
      if (k === "required_parameter" || k === "optional_parameter")
        add(n.field("pattern"), n, enclosing(n, FUNCTION_KINDS));
      else if (k === "variable_declarator") {
        const p = n.parent();
        // `var` belongs to the function (or the file); `let` and `const` to the block they sit in.
        const scope =
          p && kindOf(p) === "variable_declaration"
            ? enclosing(n, FUNCTION_KINDS)
            : enclosing(n, BLOCK_KINDS);
        add(n.field("name"), n, scope);
      } else if (k === "arrow_function") add(n.field("parameter"), n, n);
      else if (k === "for_in_statement") {
        // `for (const x of xs)` declares `x`; `for (x of xs)` assigns one that is declared elsewhere.
        const kw = n.field("kind")?.text();
        if (kw) add(n.field("left"), n, kw === "var" ? enclosing(n, FUNCTION_KINDS) : n);
      } else add(n.field("parameter"), n, n);
    }
    for (const list of this.byName.values()) list.sort((a, b) => a.start - b.start);
  }

  /**
   * The declaration of `name` that the use at `at` sees: of the declarations whose function or block contains the use,
   * the nearest one before it, else (a use before its `const`) the first. Null when no declaration is in scope.
   */
  find(name: string, at: number): Decl | null {
    const list = this.byName.get(name);
    if (!list) return null;
    let lo = 0;
    let hi = list.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if ((list[mid] as Decl).start <= at) lo = mid + 1;
      else hi = mid;
    }
    const sees = (d: Decl): boolean => d.scopeStart <= at && at < d.scopeEnd;
    for (let i = lo - 1; i >= 0; i--) if (sees(list[i] as Decl)) return list[i] as Decl;
    for (let i = lo; i < list.length; i++) if (sees(list[i] as Decl)) return list[i] as Decl;
    return null;
  }

  /** The declaration of `name` at the top of the file (what an import of it reads), if any. */
  top(name: string): Decl | null {
    return this.byName.get(name)?.find((d) => d.scopeEnd === Number.POSITIVE_INFINITY) ?? null;
  }
}

const textOf = (d: Decl): string => {
  if (d.text === undefined) {
    const p = d.node.parent();
    d.text = kindOf(d.node) === "variable_declarator" && p ? p.text() : d.node.text();
  }
  return d.text;
};

/**
 * Reads declarations for the receiver of a call: one index per file (built on its first use) and one text per class,
 * for a whole run. A declaration is looked up in the functions and blocks around the use, not in the whole file.
 */
export class ReceiverDecls {
  private readonly files = new Map<string, FileDecls | null>();
  private readonly classes = new Map<string, string>();

  constructor(private readonly deps: ReceiverDeclDeps) {}

  private declsOf(file: AdapterFileContext): FileDecls | null {
    let f = this.files.get(file.fileId);
    if (f === undefined) {
      const root = this.deps.rootOf(file);
      f = root ? new FileDecls(root) : null;
      this.files.set(file.fileId, f);
    }
    return f;
  }

  private classText(file: AdapterFileContext, n: SgNode): string | null {
    for (let a = n.parent(); a; a = a.parent()) {
      const k = kindOf(a);
      if (k !== "class_declaration" && k !== "class" && k !== "abstract_class_declaration") continue;
      const key = `${file.fileId}\0${a.range().start.index}`;
      let t = this.classes.get(key);
      if (t === undefined) {
        t = a.text();
        this.classes.set(key, t);
      }
      return t;
    }
    return null;
  }

  /** The text of the declaration of `name` that `use` sees, else of its imported declaration. */
  private declText(file: AdapterFileContext, use: SgNode | null, name: string, depth = 0): string | null {
    const decls = this.declsOf(file);
    if (!decls || depth > 2) return null;
    // At the top of an imported file the exported name is its top-level declaration.
    const d = use ? decls.find(name, use.range().start.index) : decls.top(name);
    if (d) return textOf(d);
    const hop = decls.imported.get(name);
    if (hop !== undefined) return hop;
    const sym = symbolForName(file.parsed, file.fileId, name, file.resolver);
    const fileId = sym ? fileIdOfSymId(sym) : undefined;
    const tf = fileId ? this.deps.fileOf(fileId) : undefined;
    const out =
      tf && tf !== file ? this.declText(tf, null, nameOfSymId(sym as string) ?? name, depth + 1) : null;
    decls.imported.set(name, out);
    return out;
  }

  /** The declaration text and member name of a receiver: `this.p` (the enclosing class), `x.p` or `x`. */
  of(file: AdapterFileContext, recv: SgNode): { text: string; prop: string } | null {
    const r = unparen(recv);
    if (kindOf(r) === "member_expression") {
      const obj = r.field("object");
      const prop = r.field("property")?.text();
      if (!obj || !prop) return null;
      if (kindOf(obj) === "this") {
        const text = this.classText(file, r);
        return text ? { text, prop } : null;
      }
      if (kindOf(obj) === "identifier") {
        const text = this.declText(file, obj, obj.text());
        return text ? { text, prop } : null;
      }
      return null;
    }
    if (kindOf(r) === "identifier") {
      const text = this.declText(file, r, r.text());
      return text ? { text, prop: r.text() } : null;
    }
    return null;
  }
}

const readers = new WeakMap<ReceiverDeclDeps, ReceiverDecls>();

/** The declaration text and member name of a receiver: `this.p` (the enclosing class), `x.p` or `x`. */
export function receiverDeclOf(
  file: AdapterFileContext,
  recv: SgNode,
  deps: ReceiverDeclDeps,
): { text: string; prop: string } | null {
  const r = readers.get(deps) ?? new ReceiverDecls(deps);
  readers.set(deps, r);
  return r.of(file, recv);
}
