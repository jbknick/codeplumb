/**
 * Words a source must contain for an ast-grep rule to match it, read from the rule itself. Matching a tree costs about
 * a millisecond a file and rule; looking for a word costs almost nothing, and most files hold none of a rule's words
 * (`Hono`, `findMany`). It only ever says "cannot match" (spec section 5, recipe): whatever it does not understand adds
 * no condition.
 */

interface RuleLike {
  rule: unknown;
  constraints?: unknown;
}

/** One of these must be in the source: a word, with a leading `.` when it must be the property of something. */
type Clause = readonly string[];

const METAVARIABLE = /^\${1,3}(?:[A-Z_][A-Z0-9_]*)?$/;
const WORD = /[A-Za-z_$][\w$]*/g;
/** `^(a|b)$`, `^(?:a|b)$` and `^a$`: the whole text is one of the words. */
const ALTERNATIVES = /^\^(?:\((?:\?:)?([\w|]+)\)|(\w+))\$$/;
/** Words a pattern may hold that the code it matches need not: keywords, unless they are a property name. */
const KEYWORDS = new Set(
  "abstract as async await break case catch chan class const continue debugger declare default defer delete do else enum export extends fallthrough finally for from func function get go goto if implements import in instanceof interface let map module namespace new of package private protected public range readonly return satisfies select set static struct super switch this throw try type typeof using var void while with yield".split(
    " ",
  ),
);

const isObject = (x: unknown): x is Record<string, unknown> =>
  typeof x === "object" && x !== null && !Array.isArray(x);

function patternClauses(pattern: string): Clause[] {
  // Text in quotes is left out: how a string is written is not this function's to judge.
  const code = pattern.replace(/(["'`])(?:\\.|(?!\1)[^\\])*\1?/g, (s) => " ".repeat(s.length));
  const out: Clause[] = [];
  for (const m of code.matchAll(WORD)) {
    const word = m[0];
    if (METAVARIABLE.test(word)) continue;
    if (KEYWORDS.has(word) && code[m.index - 1] !== ".") continue;
    out.push([code[m.index - 1] === "." ? `.${word}` : word]);
  }
  return out;
}

function regexClause(regex: unknown): Clause[] {
  if (typeof regex !== "string") return [];
  const m = ALTERNATIVES.exec(regex);
  const words = (m?.[1] ?? m?.[2] ?? "").split("|").filter((w) => w !== "");
  return m && words.length === (m[1] ?? m[2] ?? "").split("|").length ? [words] : [];
}

/** Keys whose rule must hold for some other node of the same file. */
const RELATIONS = ["has", "inside", "precedes", "follows"];

/** What must be in the source for `rule` to match: every clause. `not`, `matches`, `kind` and the rest add nothing. */
function clausesOf(rule: unknown): Clause[] {
  if (!isObject(rule)) return [];
  const out: Clause[] = [];
  // The object form of a pattern has a context around what is matched, so its words say nothing.
  if (typeof rule.pattern === "string") out.push(...patternClauses(rule.pattern));
  out.push(...regexClause(rule.regex));
  if (Array.isArray(rule.all)) for (const r of rule.all) out.push(...clausesOf(r));
  for (const k of RELATIONS) out.push(...clausesOf(rule[k]));
  if (Array.isArray(rule.any)) {
    // One clause of each alternative, as one: when a source has none of the words, no alternative matches.
    const each = rule.any.map(clausesOf);
    if (each.length > 0 && each.every((c) => c.length > 0))
      out.push([...new Set(each.flatMap((c) => c[0] as Clause))]);
  }
  return out;
}

/**
 * Whether every match of `rule` binds the metavariable (`$NAME`, not `$$$NAME`): only then does its constraint hold.
 * `property` when it is bound right after a `.` in every match.
 */
function bound(rule: unknown, name: string): "no" | "yes" | "property" {
  if (!isObject(rule)) return "no";
  const found: ("no" | "yes" | "property")[] = [];
  if (typeof rule.pattern === "string") {
    for (const m of rule.pattern.matchAll(WORD))
      if (m[0] === `$${name}`) found.push(rule.pattern[m.index - 1] === "." ? "property" : "yes");
  }
  if (Array.isArray(rule.all)) found.push(...rule.all.map((r) => bound(r, name)));
  for (const k of RELATIONS) found.push(bound(rule[k], name));
  if (Array.isArray(rule.any) && rule.any.length > 0) {
    const each = rule.any.map((r) => bound(r, name));
    found.push(each.includes("no") ? "no" : each.includes("yes") ? "yes" : "property");
  }
  return found.includes("property") ? "property" : found.includes("yes") ? "yes" : "no";
}

/** A dot, then what may stand between it and the name: blanks and comments. */
const DOT = String.raw`\.(?:\s|/\*[^*]*(?:\*(?!/)[^*]*)*\*/|//[^\n]*\n)*`;

function sourceOf(clause: Clause): string {
  const words = clause.map((w) => {
    const name = w.replace(/^\./, "").replaceAll("$", "\\$");
    return w.startsWith(".") ? `${DOT}${name}` : name;
  });
  // The end of a word is checked, its start is not: in `"\nget"` the text `get` follows the letter of an escape.
  return `(?:${words.join("|")})(?![\\w$])`;
}

const compiled = new WeakMap<object, RegExp[]>();

function testsOf(rule: RuleLike): RegExp[] {
  const hit = compiled.get(rule);
  if (hit) return hit;
  const clauses = clausesOf(rule.rule);
  if (isObject(rule.constraints)) {
    for (const [name, c] of Object.entries(rule.constraints)) {
      const how = bound(rule.rule, name);
      if (!isObject(c) || how === "no") continue;
      for (const words of regexClause(c.regex))
        clauses.push(how === "property" ? words.map((w) => `.${w}`) : words);
    }
  }
  const tests = [...new Set(clauses.map(sourceOf))].map((x) => new RegExp(x));
  compiled.set(rule, tests);
  return tests;
}

/** False only when no node of a file with this source can match the rule. */
export function mayMatch(rule: RuleLike, source: string): boolean {
  return testsOf(rule).every((t) => t.test(source));
}
