import {
  type AdapterFileContext,
  type AdapterNode,
  type AdapterOutput,
  cmp,
  enclosingSymbol,
  IdAllocator,
  stringValue,
  symbolForName,
  wsName,
} from "../adapters/framework.js";
import { endpointId, fileIdOfSymId, nameOfSymId } from "../ids.js";
import type { EdgeRecord } from "../types.js";
import { type CommonFacts, commonLanguageOf } from "./common.js";
import { type FileOf, type Handler, HTTP_METHODS, handlerOf, methodName } from "./common-routes.js";
import { captureNode, type FileFacts, handlerInfo } from "./engine.js";
import { type GoFacts, goStringValue, goTypeName, isStringLiteral, topLevelValues } from "./go.js";
import { goHandlerInfo } from "./go-routes.js";
import { parseExpr } from "./helpers/snippet.js";
import type { MessageEmit } from "./schema.js";

/**
 * The `message` emit of every code language (spec section 5, "Message emit"): a handler registered under a name that
 * is not a URL. The node is an `endpoint` labelled `<TYPE> <name>` with `data.message`; the name is kept as written
 * and nothing is composed onto it. A name that is not readable text makes nothing.
 */

interface Site extends Handler {
  type: string;
  name: string;
  file: AdapterFileContext;
  line: number;
  rule: string;
  adapter?: string;
  /** The call or annotation the registration is written as is named after an HTTP method (the gate). */
  httpNamed: boolean;
}

/** How far back from a registration's name the opening bracket of its call is looked for. */
const CALL_WINDOW = 300;

/**
 * Whether the call, annotation or list that holds `at` (the name, or with a `=text` name the start of the match) is
 * named after an HTTP method, read as a `method` field is: the word before the bracket, in Clojure the word after it.
 */
function namedAsHttp(source: string, at: number, literalName: boolean, clojure: boolean): boolean {
  let open = -1;
  if (literalName) open = source.indexOf("(", at);
  else
    for (let i = at - 1, depth = 0; i >= 0 && i >= at - CALL_WINDOW; i--) {
      if (source[i] === ")") depth++;
      else if (source[i] === "(" && depth-- === 0) {
        open = i;
        break;
      }
    }
  if (open < 0) return false;
  const word = clojure
    ? /^\s*([^\s()[\]{}"]+)/.exec(source.slice(open + 1, open + 80))?.[1]
    : /([A-Za-z_]\w*)\s*(?:<[^<>()]*>\s*)?$/.exec(source.slice(Math.max(0, open - 80), open))?.[1];
  return word !== undefined && HTTP_METHODS.has(methodName(word) ?? "");
}

const typeText = (raw: string | null | undefined): string =>
  (raw ?? "")
    .replace(/^.*(::|\.|\/)/, "")
    .replace(/^:+/, "")
    .toUpperCase() || "MESSAGE";

const literal = (field: string): string | null => (field.startsWith("=") ? field.slice(1) : null);

/** A TypeScript string literal, or a name bound to a constant string here or in the file it is imported from. */
function tsText(
  model: FileFacts,
  field: string,
  m: FileFacts["matches"][number],
  fileOf: FileOf,
): { value: string | null; raw: string | null } {
  const lit = literal(field);
  if (lit !== null) return { value: lit, raw: lit };
  const n = captureNode(m, field);
  if (!n) return { value: null, raw: null };
  const own = stringValue(parseExpr(n.text()));
  if (own !== null) return { value: own, raw: own };
  const constantIn = (file: AdapterFileContext, name: string): string | null => {
    for (const st of file.program() ?? []) {
      const decl = st.type === "ExportNamedDeclaration" ? (st.declaration as typeof st) : st;
      if (decl?.type !== "VariableDeclaration" || decl.kind !== "const") continue;
      for (const d of decl.declarations as { id?: { name?: string }; init?: unknown }[])
        if (d.id?.name === name) return stringValue(d.init);
    }
    return null;
  };
  const sym = symbolForName(model.file.parsed, model.file.fileId, n.text(), model.file.resolver);
  const home = sym ? fileOf(fileIdOfSymId(sym) ?? "") : undefined;
  const value =
    constantIn(model.file, n.text()) ?? (home ? constantIn(home, nameOfSymId(sym as string) ?? "") : null);
  return { value, raw: n.text() };
}

function tsSites(files: readonly (FileFacts | undefined)[], fileOf: FileOf): Site[] {
  const out: Site[] = [];
  for (const model of files) {
    for (const m of model?.matches ?? []) {
      const emit = m.rule.emit;
      if (!model || emit.kind !== "message") continue;
      const { value: name } = tsText(model, emit.name, m, fileOf);
      if (name === null) continue;
      const t = emit.type ? tsText(model, emit.type, m, fileOf) : undefined;
      const h = captureNode(m, emit.handler);
      const start = m.node.range().start.index;
      out.push({
        ...(h
          ? handlerInfo(model, h)
          : ownHandler(enclosingSymbol(model.file.parsed, model.file.fileId, start), model.file)),
        type: typeText(t?.value ?? t?.raw),
        name,
        file: model.file,
        line: m.node.range().start.line + 1,
        rule: m.rule.id,
        httpNamed: namedAsHttp(
          model.file.source,
          captureNode(m, emit.name)?.range().start.index ?? start,
          literal(emit.name) !== null,
          false,
        ),
        ...(emit.data?.adapter ? { adapter: emit.data.adapter } : {}),
      });
    }
  }
  return out;
}

/** The function around a match as its handler; module-level code has none. */
function ownHandler(id: string, file: AdapterFileContext): Handler {
  return id === file.fileId
    ? { handler: "inline", handlerSymbol: null }
    : { handler: nameOfSymId(id) ?? "inline", handlerSymbol: id };
}

function goSites(files: readonly (GoFacts | undefined)[]): Site[] {
  const out: Site[] = [];
  for (const facts of files) {
    if (!facts) continue;
    const { file, root } = facts;
    const consts = topLevelValues(root);
    for (const m of facts.matches) {
      const emit = m.rule.emit;
      if (emit.kind !== "message") continue;
      const nodeOf = (c: string | undefined) =>
        c && !c.startsWith("=") ? (m.node.getMatch(c.replace(/^\$+/, "")) ?? undefined) : undefined;
      const text = (field: string): string | null => {
        const lit = literal(field);
        if (lit !== null) return lit;
        let n = nodeOf(field);
        if (n && !isStringLiteral(n)) n = consts.get(n.text()) ?? n;
        return n && isStringLiteral(n) ? goStringValue(n) : null;
      };
      const name = text(emit.name);
      if (name === null) continue;
      const typed = emit.type ? nodeOf(emit.type) : undefined;
      const type = emit.type
        ? (text(emit.type) ?? (typed ? (goTypeName(typed) ?? typed.text()) : null))
        : null;
      const h = nodeOf(emit.handler);
      const start = m.node.range().start.index;
      out.push({
        ...(h ? goHandlerInfo(file, h) : ownHandler(enclosingSymbol(file.parsed, file.fileId, start), file)),
        type: typeText(type),
        name,
        file,
        line: m.node.range().start.line + 1,
        rule: m.rule.id,
        httpNamed: namedAsHttp(
          file.source,
          nodeOf(emit.name)?.range().start.index ?? start,
          literal(emit.name) !== null,
          false,
        ),
        ...(emit.data?.adapter ? { adapter: emit.data.adapter } : {}),
      });
    }
  }
  return out;
}

function commonSites(files: readonly (CommonFacts | undefined)[], fileOf: FileOf): Site[] {
  const out: Site[] = [];
  for (const facts of files) {
    if (!facts?.matches.some((m) => m.rule.emit.kind === "message")) continue;
    for (const m of facts.matches) {
      const emit = m.rule.emit as MessageEmit;
      if (emit.kind !== "message") continue;
      const text = (field: string): string | null => {
        const lit = literal(field);
        if (lit !== null) return lit;
        const c = m.one(field);
        if (!c) return null;
        if (c.string !== null) return c.string;
        const parts = c.template() ?? (c.name !== null ? [{ expr: c.name }] : null);
        const values = parts?.map((p) =>
          typeof p === "string" ? p : facts.parsed.constant(p.expr, c.start),
        );
        return values?.every((v) => v !== undefined) ? values.join("") : null;
      };
      const name = text(emit.name);
      if (name === null) continue;
      const typed = emit.type ? m.one(emit.type) : undefined;
      out.push({
        ...handlerOf(facts.file, m, emit.handler ? m.one(emit.handler) : undefined, fileOf),
        type: typeText(emit.type ? (text(emit.type) ?? typed?.name) : null),
        name,
        file: facts.file,
        line: m.line,
        rule: m.rule.id,
        httpNamed: namedAsHttp(
          facts.file.source,
          m.one(emit.name)?.start ?? m.start,
          literal(emit.name) !== null,
          commonLanguageOf(facts.file.path) === "clojure",
        ),
        ...(emit.data?.adapter ? { adapter: emit.data.adapter } : {}),
      });
    }
  }
  return out;
}

export function applyMessages(args: {
  repo: string;
  ts: readonly (FileFacts | undefined)[];
  go: readonly (GoFacts | undefined)[];
  common: readonly (CommonFacts | undefined)[];
  fileOf: FileOf;
}): AdapterOutput {
  const sites = [
    ...tsSites(args.ts, args.fileOf),
    ...goSites(args.go),
    ...commonSites(args.common, args.fileOf),
  ].sort((a, b) => cmp(a.file.path, b.file.path) || a.line - b.line);
  const nodes: AdapterNode[] = [];
  const edges: EdgeRecord[] = [];
  const ids = new Map<string, IdAllocator>();
  const claimed = new Set<string>();
  const httpNamed: Record<string, string[]> = {};
  for (const s of sites) {
    if (s.httpNamed) {
      httpNamed[s.rule] ??= [];
      httpNamed[s.rule]?.push(`${s.file.path}\0${s.line}`);
    }
    const label = `${s.type} ${s.name}`;
    // Two rules that match one registration make one node.
    const at = `${s.file.fileId}\0${s.line}\0${label}`;
    if (claimed.has(at)) continue;
    claimed.add(at);
    const ws = s.file.ws.id;
    const alloc = ids.get(ws) ?? new IdAllocator();
    ids.set(ws, alloc);
    const id = alloc.take(endpointId(args.repo, wsName(ws), label));
    nodes.push({
      id,
      kind: "endpoint",
      ws,
      label,
      fileId: s.file.fileId,
      rules: [s.rule],
      data: {
        ...(s.adapter ? { adapter: s.adapter } : {}),
        method: s.type,
        path: s.name,
        message: true,
        handler: s.handler,
        ...(s.handlerSpan ? { handlerSpan: s.handlerSpan } : {}),
        file: s.file.path,
        line: s.line,
      },
    });
    if (s.handlerSymbol) {
      edges.push({
        src: id,
        dst: s.handlerSymbol,
        kind: "handles",
        confidence: "high",
        count: 1,
        evidence: [`${s.file.path}:${s.line}`],
        fileId: s.file.fileId,
        rules: [s.rule],
      });
    }
  }
  return { nodes, edges, httpNamed };
}
