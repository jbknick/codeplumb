import type { SgNode } from "@ast-grep/napi";
import { type AdapterFileContext, symbolForName } from "../../adapters/framework.js";
import { fileIdOfSymId, nameOfSymId } from "../../ids.js";

/**
 * The declaration of a receiver, as text, for the rules whose `receiverDecl` regexes read it (a `read`, a `write` or a
 * `request` emit). The text is the statement or parameter that declares the receiver's name nearest before the use,
 * else the one of the file it is imported from; for `this.p` it is the enclosing class.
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

function enclosingClassText(n: SgNode): string | null {
  for (let a = n.parent(); a; a = a.parent()) {
    const k = kindOf(a);
    if (k === "class_declaration" || k === "class" || k === "abstract_class_declaration") return a.text();
  }
  return null;
}

/** What the lookup needs from the engine: the syntax tree of a file and any read file by id. */
export interface ReceiverDeclDeps {
  rootOf: (file: AdapterFileContext) => SgNode | null;
  fileOf: (fileId: string) => AdapterFileContext | undefined;
}

/** The text of the statement or parameter that declares `name` nearest before `use`, else of its imported declaration. */
function declText(
  file: AdapterFileContext,
  use: SgNode,
  name: string,
  deps: ReceiverDeclDeps,
  depth = 0,
): string | null {
  const root = deps.rootOf(file);
  if (!root || depth > 2) return null;
  const re = `^${escapeRe(name)}$`;
  const found = root.findAll({
    rule: {
      any: [
        { kind: "required_parameter", has: { field: "pattern", regex: re } },
        { kind: "optional_parameter", has: { field: "pattern", regex: re } },
        { kind: "variable_declarator", has: { field: "name", regex: re } },
      ],
    },
  });
  const at = use.range().start.index;
  let best: SgNode | undefined;
  for (const d of found) if (d.range().start.index <= at) best = d;
  if (!best && found[0]) best = found[0];
  if (best) {
    const p = best.parent();
    return kindOf(best) === "variable_declarator" && p ? p.text() : best.text();
  }
  const sym = symbolForName(file.parsed, file.fileId, name, file.resolver);
  const fileId = sym ? fileIdOfSymId(sym) : undefined;
  const tf = fileId ? deps.fileOf(fileId) : undefined;
  return tf && tf !== file ? declText(tf, use, nameOfSymId(sym as string) ?? name, deps, depth + 1) : null;
}

/** The declaration text and member name of a receiver: `this.p` (the enclosing class), `x.p` or `x`. */
export function receiverDeclOf(
  file: AdapterFileContext,
  recv: SgNode,
  deps: ReceiverDeclDeps,
): { text: string; prop: string } | null {
  const r = unparen(recv);
  if (kindOf(r) === "member_expression") {
    const obj = r.field("object");
    const prop = r.field("property")?.text();
    if (!obj || !prop) return null;
    if (kindOf(obj) === "this") {
      const text = enclosingClassText(r);
      return text ? { text, prop } : null;
    }
    if (kindOf(obj) === "identifier") {
      const text = declText(file, obj, obj.text(), deps);
      return text ? { text, prop } : null;
    }
    return null;
  }
  if (kindOf(r) === "identifier") {
    const text = declText(file, r, r.text(), deps);
    return text ? { text, prop: r.text() } : null;
  }
  return null;
}
