import { type FileFacts, factsOf, headOf, Lines } from "../lang/clojure/facts.js";
import { type Coll, type Form, readForms, type Sym } from "../lang/clojure/reader.js";
import type { RegexRunner } from "./helpers/bounded-regex.js";
import { runFailure } from "./helpers/text-rules.js";
import type { ClojureRule } from "./schema.js";

/**
 * Clojure rules (spec section 5, "Common rules"). There is no tree-sitter grammar for Clojure here, so a pattern is
 * Clojure text, read by the same reader as the code, and matched form by form. A rule and its repository are untrusted:
 * every step is counted against a budget, regular expressions run only in the bounded worker, and the walk goes no
 * deeper than the reader nests.
 */

/** The most matching steps one rule takes on one file; past it the rule reports an error. */
export const MATCH_STEPS_MAX = 2_000_000;

export interface ClojureFile {
  source: string;
  facts: FileFacts;
  forms: Form[];
  lines: Lines;
  /** Every form that can be matched, in source order, with the collection around it. */
  nodes: Form[];
  parent: Map<Form, Form>;
}

/** A `(quote ...)` holds data and a `(comment ...)` code that never runs. */
export const isInert = (f: Form): boolean => {
  const head = f.t === "list" ? headOf(f) : undefined;
  return head?.name === "quote" || (head?.name === "comment" && head.ns === undefined);
};

/** The forms a matcher walks into: a quoted form is data and is not entered. */
const childrenOf = (f: Form): Form[] => {
  if (f.t === "quote" || isInert(f)) return [];
  return "items" in f ? f.items : [];
};

export function readClojure(source: string): ClojureFile {
  const facts = factsOf(source);
  const forms = readForms(source).forms;
  const nodes: Form[] = [];
  const parent = new Map<Form, Form>();
  const walk = (f: Form): void => {
    if (f.t === "quote" || isInert(f)) return;
    if (f.t !== "rcond") nodes.push(f);
    for (const c of childrenOf(f)) {
      parent.set(c, f);
      walk(c);
    }
  };
  for (const f of forms) walk(f);
  return { source, facts, forms, lines: new Lines(source), nodes, parent };
}

/** The metavariables a match bound: `$X` one form, `$$$X` several. */
export interface Bindings {
  one: Map<string, Form>;
  many: Map<string, Form[]>;
}

export interface ClojureConstraint {
  regex?: string | undefined;
  kind?: string | undefined;
}

export const textOf = (file: ClojureFile, f: Form): string => file.source.slice(f.s, f.e);

/** The constraint kind of a form. A regular expression literal is none of them. */
export const clojureKind = (file: ClojureFile, f: Form): string =>
  f.t === "str" && file.source[f.s] === "#" ? "other" : f.t === "rcond" ? "list" : f.t;

const SINGLE = /^\$([A-Z_][A-Z0-9_]*)$/;
const MULTI = /^\$\$\$([A-Z_][A-Z0-9_]*)?$/;
const singleName = (p: Form): string | null =>
  p.t === "sym" && p.ns === undefined ? (SINGLE.exec(p.name)?.[1] ?? null) : null;
const multiName = (p: Form): string | null => {
  if (p.t !== "sym" || p.ns !== undefined) return null;
  const m = MULTI.exec(p.name);
  return m ? (m[1] ?? "_") : null;
};

class BudgetSpent extends Error {}

interface Ctx {
  file: ClojureFile;
  steps: number;
}

const tick = (c: Ctx): void => {
  if (++c.steps > MATCH_STEPS_MAX) throw new BudgetSpent();
};

const copy = (b: Bindings): Bindings => ({ one: new Map(b.one), many: new Map(b.many) });
const assign = (into: Bindings, from: Bindings): void => {
  for (const [k, v] of from.one) into.one.set(k, v);
  for (const [k, v] of from.many) into.many.set(k, v);
};

/**
 * Whether a pattern symbol names the code symbol: the same text, or what the file's requires make of the code symbol
 * is the pattern's full name. An unqualified pattern never matches a qualified code symbol.
 */
function symbolMatches(c: Ctx, p: Sym, s: Sym): boolean {
  if (p.ns === s.ns && p.name === s.name) return true;
  const req = c.file.facts.requires;
  if (s.ns === undefined) {
    const refer = req.refers.get(s.name);
    if (p.ns === undefined) return refer?.name === p.name;
    if (refer) return refer.ns === p.ns && refer.name === p.name;
    const local = c.file.facts.definitions.some((d) => d.var === s.name);
    return s.name === p.name && !local && req.all.includes(p.ns);
  }
  if (p.ns === undefined) return false;
  return s.name === p.name && req.aliases.get(s.ns) === p.ns;
}

/** Matches one pattern form against one form, adding to `b` (which is only changed by a match). */
function matchForm(c: Ctx, p: Form, f: Form, b: Bindings): boolean {
  tick(c);
  const name = singleName(p);
  if (name !== null) {
    if (name === "_") return true;
    const prev = b.one.get(name);
    if (prev) return textOf(c.file, prev) === textOf(c.file, f);
    b.one.set(name, f);
    return true;
  }
  switch (p.t) {
    case "sym":
      return f.t === "sym" && symbolMatches(c, p, f);
    case "kw":
    case "str":
    case "num":
    case "char":
    case "other":
      return f.t === p.t && "text" in f && f.text === p.text;
    case "list":
    case "vec":
    case "set":
    case "quote": {
      if (f.t !== p.t) return false;
      const next = copy(b);
      if (!matchItems(c, p.items, f.items, next)) return false;
      assign(b, next);
      return true;
    }
    case "map": {
      if (f.t !== "map") return false;
      const next = copy(b);
      if (!matchMap(c, p, f, next)) return false;
      assign(b, next);
      return true;
    }
    default:
      return false;
  }
}

/** Every key of the pattern is in the form, its value matching; order does not matter. */
function matchMap(c: Ctx, p: Coll, f: Coll, b: Bindings): boolean {
  const items = p.items.filter((x) => multiName(x) === null);
  const used = new Set<number>();
  for (let k = 0; k + 1 < items.length; k += 2) {
    let found = false;
    for (let j = 0; j + 1 < f.items.length && !found; j += 2) {
      if (used.has(j)) continue;
      const next = copy(b);
      if (!matchForm(c, items[k] as Form, f.items[j] as Form, next)) continue;
      if (!matchForm(c, items[k + 1] as Form, f.items[j + 1] as Form, next)) continue;
      assign(b, next);
      used.add(j);
      found = true;
    }
    if (!found) return false;
  }
  return true;
}

function bindMany(c: Ctx, b: Bindings, name: string, forms: Form[]): boolean {
  if (name === "_") return true;
  const prev = b.many.get(name);
  const text = (list: Form[]) => list.map((x) => textOf(c.file, x)).join(" ");
  if (prev) return text(prev) === text(forms);
  b.many.set(name, forms);
  return true;
}

/**
 * A sequence of pattern items against a sequence of forms. A `$$$X` with no other `$$$` after it takes what the rest
 * of the pattern leaves; otherwise it stops at the first place where the items up to the next `$$$` match. There is no
 * backtracking past that place, which keeps the cost linear in the forms for each pattern item.
 */
function matchItems(c: Ctx, ps: readonly Form[], fs: readonly Form[], b: Bindings): boolean {
  let i = 0;
  let j = 0;
  while (i < ps.length) {
    const many = multiName(ps[i] as Form);
    if (many === null) {
      if (j >= fs.length || !matchForm(c, ps[i] as Form, fs[j] as Form, b)) return false;
      i++;
      j++;
      continue;
    }
    let end = i + 1;
    while (end < ps.length && multiName(ps[end] as Form) === null) end++;
    const segment = ps.slice(i + 1, end);
    const last = end === ps.length;
    let at = last ? fs.length - segment.length : j;
    if (at < j) return false;
    for (;;) {
      const next = copy(b);
      if (segment.every((p, k) => at + k < fs.length && matchForm(c, p, fs[at + k] as Form, next))) {
        assign(b, next);
        break;
      }
      tick(c);
      if (last || ++at + segment.length > fs.length) return false;
    }
    // With nothing between two `$$$`, the first takes nothing.
    if (!bindMany(c, b, many, fs.slice(j, at))) return false;
    j = at + segment.length;
    i = end;
  }
  return j === fs.length;
}

/** The first descendant of `f` (not `f` itself) that matches the rule. */
function hasMatch(c: Ctx, rule: ClojureRule, f: Form, b: Bindings): boolean {
  for (const child of childrenOf(f)) {
    tick(c);
    if (matchRule(c, rule, child, b) || hasMatch(c, rule, child, b)) return true;
  }
  return false;
}

/** All the keys of a rule object hold for the form; `b` is only changed by a match. */
function matchRule(c: Ctx, rule: ClojureRule, f: Form, b: Bindings): boolean {
  tick(c);
  const next = copy(b);
  if (rule.pattern !== undefined) {
    const p = patternOf(rule.pattern);
    if (!p || !matchForm(c, p, f, next)) return false;
  }
  for (const r of rule.all ?? []) if (!matchRule(c, r, f, next)) return false;
  if (rule.any && !rule.any.some((r) => matchRule(c, r, f, next))) return false;
  if (rule.inside) {
    let found = false;
    for (let a = c.file.parent.get(f); a && !found; a = c.file.parent.get(a))
      found = matchRule(c, rule.inside, a, next);
    if (!found) return false;
  }
  if (rule.has && !hasMatch(c, rule.has, f, next)) return false;
  if (rule.not && matchRule(c, rule.not, f, copy(next))) return false;
  assign(b, next);
  return true;
}

const patterns = new Map<string, Form | null>();
const PATTERN_CACHE_MAX = 2000;

/** The one form a pattern text holds; null when it is not exactly one complete form. */
function patternOf(text: string): Form | null {
  let p = patterns.get(text);
  if (p === undefined) {
    const read = readForms(text);
    p = read.forms.length === 1 && read.errors.length === 0 ? (read.forms[0] as Form) : null;
    if (patterns.size >= PATTERN_CACHE_MAX) patterns.clear();
    patterns.set(text, p);
  }
  return p;
}

function patternError(rule: ClojureRule): string | undefined {
  if (rule.pattern !== undefined && !patternOf(rule.pattern)) return "a pattern must be one complete form";
  for (const r of [...(rule.all ?? []), ...(rule.any ?? []), rule.not, rule.inside, rule.has]) {
    const e = r ? patternError(r) : undefined;
    if (e) return e;
  }
  return undefined;
}

/** What the constraints of a run share: the regex worker and its answer for each (regex, text). */
export interface RegexSession {
  runner: RegexRunner;
  seen: Map<string, boolean>;
}

export interface RegexNeed {
  regex: string;
  text: string;
}

const keyOf = (regex: string, text: string): string => `${regex}\0${text}`;

/** The texts one worker job tests: small enough that honest ones are far inside the job budget. */
const BATCH_TEXTS = 500;
const BATCH_CHARS = 65_536;

/**
 * The matches whose regex constraints hold. The texts of one regex are tested together, so a run of many files costs
 * few worker jobs; `failed` names each rule whose regex could not run, with the reason.
 */
export function settle<T extends { rule: { id: string }; needs?: readonly RegexNeed[] }>(
  matches: readonly T[],
  session: RegexSession,
): { matches: T[]; failed: Map<string, string> } {
  const wanted = new Map<string, Set<string>>();
  for (const m of matches) {
    for (const n of m.needs ?? []) {
      if (session.seen.has(keyOf(n.regex, n.text))) continue;
      const texts = wanted.get(n.regex) ?? new Set();
      wanted.set(n.regex, texts.add(n.text));
    }
  }
  const errors = new Map<string, string>();
  for (const [regex, texts] of wanted) {
    let batch: string[] = [];
    let size = 0;
    const flush = (): void => {
      if (batch.length === 0 || errors.has(regex)) return;
      const r = session.runner.test(regex, batch);
      if (!r.ok) errors.set(regex, runFailure(r, session.runner));
      else for (const [i, t] of batch.entries()) session.seen.set(keyOf(regex, t), r.hits[i] === true);
      batch = [];
      size = 0;
    };
    for (const text of texts) {
      if (batch.length >= BATCH_TEXTS || size + text.length > BATCH_CHARS) flush();
      batch.push(text);
      size += text.length;
    }
    flush();
  }
  const failed = new Map<string, string>();
  const out = matches.filter((m) => {
    for (const n of m.needs ?? []) {
      const error = errors.get(n.regex);
      if (error !== undefined) failed.set(m.rule.id, error);
      if (session.seen.get(keyOf(n.regex, n.text)) !== true) return false;
    }
    return true;
  });
  return { matches: out.filter((m) => !failed.has(m.rule.id)), failed };
}

export interface ClojureMatch {
  form: Form;
  bindings: Bindings;
  /** The regex constraints still to test. */
  needs: RegexNeed[];
}

/** Every form of the file the rule matches, in source order; `error` when the rule cannot run. */
export function matchClojure(
  file: ClojureFile,
  rule: ClojureRule,
  constraints: Record<string, ClojureConstraint> | undefined,
): { matches: ClojureMatch[]; error?: string } {
  const bad = patternError(rule);
  if (bad) return { matches: [], error: bad };
  const ctx: Ctx = { file, steps: 0 };
  const out: ClojureMatch[] = [];
  try {
    for (const form of file.nodes) {
      tick(ctx);
      const bindings: Bindings = { one: new Map(), many: new Map() };
      if (!matchRule(ctx, rule, form, bindings)) continue;
      let ok = true;
      const needs: RegexNeed[] = [];
      for (const [name, k] of Object.entries(constraints ?? {})) {
        const bound = bindings.one.has(name)
          ? [bindings.one.get(name) as Form]
          : (bindings.many.get(name) ?? []);
        for (const f of bound) {
          if (k.kind !== undefined && clojureKind(file, f) !== k.kind) ok = false;
          if (!ok) break;
          if (k.regex !== undefined) needs.push({ regex: k.regex, text: textOf(file, f) });
        }
        if (!ok) break;
      }
      if (ok) out.push({ form, bindings, needs });
    }
  } catch (err) {
    if (err instanceof BudgetSpent)
      return { matches: [], error: "the rule takes too many steps on one file" };
    throw err;
  }
  return { matches: out };
}
