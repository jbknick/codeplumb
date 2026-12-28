import { matchesAny } from "../config/index.js";
import { DEFAULT_SIZE_LIMITS, RULES_FILE } from "../rules/schema.js";
import { codeColumns } from "../text/codeColumns.js";
import { cleanUntrustedText } from "../text/untrusted.js";

/**
 * A suppression the head adds or a rule file it weakens, against the base (spec section 14, "Suppressions"). `line`
 * is the 1-based line in the head, or 0 for a hit that is not on one line (a deleted test file, a weakened rule file).
 * `what` is plain, cleaned text.
 */
export interface SuppressionHit {
  line: number;
  what: string;
  /** Set on a type escape, removed tests or a loosened limit: a warning that never blocks, whatever `checks.suppressions` says. */
  soft?: true;
}

const WHAT_MAX = 80;
const clean = (s: string): string => cleanUntrustedText(s, WHAT_MAX);

const JS = /\.(?:[cm]?[jt]sx?|vue|svelte)$/;
const PY = /\.pyi?$/;
const GO = /\.go$/;
const RS = /\.rs$/;
const JAVA = /\.java$/;
const CS = /\.cs$/;
const CLJ = /\.(?:clj[sc]?|edn)$/;

interface Pattern {
  re: RegExp;
  /** Label of the hit; default is the matched text with white space squeezed. */
  label?: string;
  /** A hit that never blocks (`soft`). */
  soft?: true;
  /** The pattern skips test files, where it is normal. */
  skipTests?: true;
  /** A match inside a comment or a string literal on its line is no hit (`codeColumns`). */
  codeOnly?: true;
}
interface Family {
  files: RegExp;
  patterns: Pattern[];
}

/** The modifiers a test call can chain next to `skip` (`it.concurrent.skip(`); one list for the skip and test-case patterns. */
const TEST_MODIFIERS = "concurrent|sequential|fails|failing|each";

const FAMILIES: Family[] = [
  {
    files: JS,
    patterns: [
      { re: /eslint-disable-next-line|eslint-disable-line|eslint-disable/g },
      { re: /@ts-ignore|@ts-expect-error|@ts-nocheck/g },
      { re: /biome-ignore/g },
      // Tests.
      { re: /\b(?:it|describe|test)\.only\b/g },
      // Chained forms count too: `it.skip.each(`, `test.concurrent.skip(`, `describe.skip.each(`. Each group is bounded
      // and `skip` is in neither, so the pattern stays linear.
      {
        re: new RegExp(
          `\\b(?:it|describe|test)(?:\\.(?:${TEST_MODIFIERS})){0,3}\\.skip(?:\\.(?:${TEST_MODIFIERS})){0,3}\\(`,
          "g",
        ),
      },
      { re: /\bxit\(/g },
      { re: /\bxdescribe\(/g },
      // Type escapes: soft hits, and normal in test files.
      // `as any` ends a cast: the end of the line, a closing token, `?`, a comment, or `as` / `satisfies` follows, so
      // prose ("as any other", JSX text ending "as any.") is no hit. A match in a comment or a string literal on its line is none either.
      {
        re: /\bas any(?=\s*(?:$|[);,[\]}>|&=:?]|\/[/*]|(?:as|satisfies)\b))/g,
        label: "as any",
        soft: true,
        skipTests: true,
        codeOnly: true,
      },
      { re: /\bas unknown as\b/g, label: "as unknown as", soft: true, skipTests: true, codeOnly: true },
    ],
  },
  {
    files: PY,
    patterns: [
      { re: /#\s*type:\s*ignore/g, label: "# type: ignore" },
      { re: /#\s*noqa/g, label: "# noqa" },
      { re: /#\s*pyright:\s*ignore/g, label: "# pyright: ignore" },
      { re: /#\s*pylint:\s*disable/g, label: "# pylint: disable" },
      { re: /@pytest\.mark\.skip/g },
    ],
  },
  {
    files: GO,
    patterns: [{ re: /\/\/\s*nolint/g, label: "//nolint" }, { re: /\bt\.Skip(?:f|Now)?\(/g }],
  },
  { files: RS, patterns: [{ re: /#!?\[allow\(/g, label: "#[allow(" }, { re: /#\[ignore\]/g }] },
  {
    files: JAVA,
    patterns: [{ re: /@SuppressWarnings/g }, { re: /@Disabled/g }, { re: /@Ignore\b/g }],
  },
  {
    files: CS,
    patterns: [
      { re: /#pragma\s+warning\s+disable/g, label: "#pragma warning disable" },
      { re: /\[SuppressMessage/g },
      { re: /\[Ignore\b/g, label: "[Ignore" },
    ],
  },
  {
    files: CLJ,
    patterns: [
      { re: /#_\s*:clj-kondo\/ignore/g, label: "#_:clj-kondo/ignore" },
      { re: /\^:clj-kondo\/ignore/g },
    ],
  },
];

/** Paths of test files: a deleted one is a hit (`*.test.*`, `*.spec.*`, `*_test.*`, `test_*.py`, `*Test.java`, `*Tests.cs`). */
export function isTestFilePath(p: string): boolean {
  // String checks on the base name, so a long run of `.test.` or `_test.` cannot make a regex backtrack.
  const name = p.slice(p.lastIndexOf("/") + 1);
  const dot = name.indexOf(".test.");
  if (dot >= 0 && name.length > dot + ".test.".length) return true;
  const spec = name.indexOf(".spec.");
  if (spec >= 0 && name.length > spec + ".spec.".length) return true;
  const us = name.indexOf("_test.");
  if (us >= 0 && name.length > us + "_test.".length) return true;
  // Type tests (`*.test-d.ts`, `*.spec-d.ts`).
  for (const mark of [".test-d.", ".spec-d."]) {
    const at = name.indexOf(mark);
    if (at >= 0 && name.length > at + mark.length) return true;
  }
  if (name.startsWith("test_") && name.length >= "test_.py".length && name.endsWith(".py")) return true;
  return p.endsWith("Test.java") || p.endsWith("Tests.cs");
}

interface Occurrence {
  what: string;
  line: number;
  text: string;
  soft: boolean;
}

/** A cheap test before the cast patterns are run over a whole text. */
const mayHoldCast = (text: string): boolean => text.includes("as any") || text.includes("as unknown as");

/** True for a file whose type escapes are reported at all: JS or TS, and not a test file. */
export const canHoldCasts = (path: string): boolean => JS.test(path) && !isTestFilePath(path);

/** A type escape by what it is and the trimmed text of its line: how a moved one is recognized. */
export interface Cast {
  what: string;
  text: string;
}

/** The type escapes a change adds to and takes from one file. */
export interface CastChanges {
  path: string;
  /** Casts on lines the base does not have. */
  added: Cast[];
  /** Casts on lines the head does not have. */
  removed: Cast[];
  /** Per `what`, how many fewer the head has: at most this many of `removed` can have left the file. */
  lost: Map<string, number>;
}

const castKey = (c: Cast): string => `${c.what}\n${c.text}`;

/** The occurrences of `list` beyond those `other` has on a line of the same text. */
function beyond<T extends Cast>(list: T[], other: Cast[]): T[] {
  const left = new Map<string, number>();
  for (const o of other) left.set(castKey(o), (left.get(castKey(o)) ?? 0) + 1);
  return list.filter((o) => {
    const n = left.get(castKey(o)) ?? 0;
    if (n > 0) left.set(castKey(o), n - 1);
    return n === 0;
  });
}

/** `headText` undefined: the file is gone. */
export function castChanges(
  baseText: string | undefined,
  headText: string | undefined,
  path: string,
): CastChanges {
  const casts = (text: string | undefined): Occurrence[] =>
    text === undefined || !canHoldCasts(path) || !mayHoldCast(text)
      ? []
      : occurrences(text, path).filter((o) => o.soft);
  const was = casts(baseText);
  const now = casts(headText);
  const lost = new Map<string, number>();
  for (const o of was) lost.set(o.what, (lost.get(o.what) ?? 0) + 1);
  for (const o of now) lost.set(o.what, (lost.get(o.what) ?? 0) - 1);
  const plain = (o: Occurrence): Cast => ({ what: o.what, text: o.text });
  return { path, added: beyond(now, was).map(plain), removed: beyond(was, now).map(plain), lost };
}

/**
 * The casts that only moved between files of one change: per path, the added ones that another file lost, matched one
 * for one on `what` and line text, in the order the files are given. Pure.
 */
export function movedCasts(files: CastChanges[]): Map<string, Cast[]> {
  const sources = new Map<string, CastChanges[]>();
  const left = new Map<CastChanges, { lost: Map<string, number>; lines: Map<string, number> }>();
  for (const f of files) {
    const lines = new Map<string, number>();
    for (const c of f.removed) {
      const key = castKey(c);
      if (!lines.has(key)) sources.set(key, [...(sources.get(key) ?? []), f]);
      lines.set(key, (lines.get(key) ?? 0) + 1);
    }
    left.set(f, { lost: new Map(f.lost), lines });
  }
  const out = new Map<string, Cast[]>();
  for (const f of files)
    for (const c of f.added) {
      const key = castKey(c);
      for (const from of sources.get(key) ?? []) {
        const s = left.get(from);
        if (from.path === f.path || s === undefined) continue;
        const lines = s.lines.get(key) ?? 0;
        const lost = s.lost.get(c.what) ?? 0;
        if (lines <= 0 || lost <= 0) continue;
        s.lines.set(key, lines - 1);
        s.lost.set(c.what, lost - 1);
        out.set(f.path, [...(out.get(f.path) ?? []), c]);
        break;
      }
    }
  return out;
}

function occurrences(text: string, path: string): Occurrence[] {
  const fams = FAMILIES.filter((f) => f.files.test(path));
  if (fams.length === 0) return [];
  const out: Occurrence[] = [];
  const inTest = isTestFilePath(path);
  const lines = text.split("\n");
  // A multi-line template literal is followed from line to line, only for a file that can hold a cast.
  const carry = !inTest && JS.test(path) && mayHoldCast(text) ? { template: false } : undefined;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i] ?? "";
    const trimmed = l.trim(); // once per line: a line with many matches shares it
    // `codeColumns`, for a line with a match of a `codeOnly` pattern, and for one that can open or close a template.
    let columns: boolean[] | undefined =
      carry !== undefined && (carry.template || l.includes("`")) ? codeColumns(l, carry) : undefined;
    for (const fam of fams)
      for (const p of fam.patterns) {
        if (p.skipTests === true && inTest) continue;
        p.re.lastIndex = 0;
        for (const m of l.matchAll(p.re)) {
          if (p.codeOnly === true) {
            columns ??= codeColumns(l);
            if (columns[m.index] !== true) continue;
          }
          out.push({
            what: p.label ?? m[0].replace(/\s+/g, " "),
            line: i + 1,
            text: trimmed,
            soft: p.soft === true,
          });
        }
      }
  }
  return out;
}

// Test cases and assertions: anchored on a call, no nested quantifiers, so a long line cannot make them backtrack.
// A dotted form (`it.skip(`, `test.each(`) or `xit(` is a test case too, so skipping a test is not also a removed one.
// `skipIf(` / `runIf(` count at their opening parenthesis, so the condition is never read, however it is written.
const TEST_CASE = new RegExp(
  `(?<![\\w.$])(?:(?:it|test)(?:\\.(?:skip|todo|only|${TEST_MODIFIERS}))*(?:\\.(?:skipIf|runIf))?|xit)\\(`,
  "g",
);
const ASSERTION = /(?<![\w.$])(?:expect(?:\.(?:soft|poll))?|assert(?:\.\w{1,40})?)\(/g;

function countCalls(text: string, re: RegExp): number {
  let n = 0;
  for (const l of text.split("\n")) {
    if (l.trimStart().startsWith("//")) continue;
    re.lastIndex = 0;
    for (const _ of l.matchAll(re)) n++;
  }
  return n;
}

/** A test file that exists at the base and the head with fewer test cases (else fewer assertions): one soft hit. */
function removedTests(baseText: string | undefined, headText: string, path: string): SuppressionHit[] {
  if (baseText === undefined || !JS.test(path) || !isTestFilePath(path)) return [];
  const cases = countCalls(baseText, TEST_CASE) - countCalls(headText, TEST_CASE);
  if (cases > 0)
    return [{ line: 0, what: `${cases} ${cases === 1 ? "test case" : "test cases"} removed`, soft: true }];
  const asserts = countCalls(baseText, ASSERTION) - countCalls(headText, ASSERTION);
  return asserts > 0
    ? [{ line: 0, what: `${asserts} ${asserts === 1 ? "assertion" : "assertions"} removed`, soft: true }]
    : [];
}

/** The most soft hits of one kind reported for one file; a hostile file cannot produce an unbounded list. */
const SOFT_HITS_MAX = 20;

/** Occurrences whose count per `what` is higher than at the base; the ones on lines the base does not have come first. */
function addedOccurrences(
  baseText: string | undefined,
  headText: string,
  path: string,
  moved: readonly Cast[],
): SuppressionHit[] {
  const head = occurrences(headText, path);
  if (head.length === 0) return [];
  const base = baseText === undefined ? [] : occurrences(baseText, path);
  const baseCount = new Map<string, number>();
  // Per `what`, then per line text: no joined key, so a very long line is hashed once, not once per match.
  const baseLines = new Map<string, Map<string, number>>();
  for (const o of base) {
    baseCount.set(o.what, (baseCount.get(o.what) ?? 0) + 1);
    const m = baseLines.get(o.what) ?? new Map<string, number>();
    baseLines.set(o.what, m);
    m.set(o.text, (m.get(o.text) ?? 0) + 1);
  }
  const byWhat = new Map<string, Occurrence[]>();
  for (const o of head) {
    const list = byWhat.get(o.what);
    if (list === undefined) byWhat.set(o.what, [o]);
    else list.push(o);
  }
  const hits: SuppressionHit[] = [];
  for (const [what, occ] of byWhat) {
    let extra = occ.length - (baseCount.get(what) ?? 0);
    if (extra <= 0) continue;
    // Occurrences on a line that the base also has (same text) are the old ones; the rest are new.
    const left = new Map(baseLines.get(what));
    const fresh: Occurrence[] = [];
    const old: Occurrence[] = [];
    for (const o of occ) {
      const n = left.get(o.text) ?? 0;
      if (n > 0) {
        left.set(o.text, n - 1);
        old.push(o);
      } else fresh.push(o);
    }
    // A cast that came from another file of the change is not a new one.
    const came = moved.filter((c) => c.what === what);
    const added = came.length === 0 ? fresh : beyond(fresh, came);
    extra -= fresh.length - added.length;
    if (extra <= 0) continue;
    const chosen = [...added, ...old.reverse()].slice(0, extra);
    // A soft hit is capped per file: the first SOFT_HITS_MAX, with the rest counted in the last one's text.
    const capped = chosen[0]?.soft === true && chosen.length > SOFT_HITS_MAX;
    const shown = capped ? chosen.slice(0, SOFT_HITS_MAX).sort((a, b) => a.line - b.line) : chosen;
    shown.forEach((o, i) => {
      const more = capped && i === shown.length - 1 ? ` (+${chosen.length - shown.length} more)` : "";
      hits.push({ line: o.line, what: clean(what + more), ...(o.soft ? { soft: true as const } : {}) });
    });
  }
  return hits.sort((a, b) => a.line - b.line);
}

const base = (p: string): string => p.slice(p.lastIndexOf("/") + 1);

function parseJson(text: string | undefined): unknown {
  if (text === undefined) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** Checks that are off while their key is missing from `checks`. */
const OFF_BY_DEFAULT: readonly string[] = ["size"];
const LOWERABLE_CHECKS = ["cycles", "duplicates", "suppressions", "crossings"] as const;

/**
 * The numeric limits of rules.json: the key is both the block's name and its `checks` switch, the value holds each
 * limit's default. A higher number is a looser limit.
 */
const NUMERIC_LIMITS = { size: DEFAULT_SIZE_LIMITS };

/** A limit raised, or a block of limits deleted, while its check is `warn` at the base and the head. */
function loosenedLimits(b: Record<string, unknown>, h: Record<string, unknown>): string[] {
  const hits: string[] = [];
  const switchOf = (v: Record<string, unknown>, k: string): unknown =>
    isObj(v.checks) ? v.checks[k] : undefined;
  for (const [name, defaults] of Object.entries(NUMERIC_LIMITS)) {
    // With the check off at the base no limit was in force; turning it off has its own hit.
    if (switchOf(b, name) !== "warn" || switchOf(h, name) !== "warn") continue;
    const was = b[name];
    const now = h[name];
    if (isObj(was) && !isObj(now)) {
      hits.push(`rules.json ${name} limits removed`);
      continue;
    }
    for (const [key, fallback] of Object.entries(defaults)) {
      const limit = (block: unknown): number => {
        const v = isObj(block) ? block[key] : undefined;
        return typeof v === "number" ? v : fallback;
      };
      if (limit(now) > limit(was))
        hits.push(`rules.json ${name}.${key} raised ${limit(was)} -> ${limit(now)}`);
    }
  }
  return hits;
}

/** A rules file, at any depth. Its soft hits are reported even where the soft hits of other files are dropped. */
const isRulesJson = (p: string): boolean => p === RULES_FILE || p.endsWith(`/${RULES_FILE}`);

/**
 * The hits to report for a file. `quiet` (the caller's test of a generated or ignored file) drops the soft ones,
 * except those of a rules file.
 */
export function reportableHits<T extends { soft?: true }>(hits: T[], path: string, quiet: boolean): T[] {
  return !quiet || isRulesJson(path) ? hits : hits.filter((h) => h.soft !== true);
}

/** JSON with object keys sorted, so two values that differ only in key order are equal. */
function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, v) =>
    isObj(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1))) : v,
  );
}

/** `.codeplumb/rules.json`: a group removed, a check or group mode lowered from block, a `mayUse` entry added (or a boundary lifted), a check turned `off`, a numeric limit loosened. */
function weakenedRules(baseText: string | undefined, headText: string): SuppressionHit[] {
  const b = parseJson(baseText);
  const h = parseJson(headText);
  if (!isObj(b) || !isObj(h)) return [];
  const hits: string[] = [];
  const groups = (v: Record<string, unknown>): Map<string, Record<string, unknown>> => {
    const m = new Map<string, Record<string, unknown>>();
    if (Array.isArray(v.groups))
      for (const g of v.groups) if (isObj(g) && typeof g.id === "string") m.set(g.id, g);
    return m;
  };
  const bg = groups(b);
  const hg = groups(h);
  for (const [id, g] of bg) {
    const now = hg.get(id);
    if (now === undefined) {
      hits.push(`rules.json group removed: ${id}`);
      continue;
    }
    const was = Array.isArray(g.mayUse) ? (g.mayUse as unknown[]) : null;
    const is = Array.isArray(now.mayUse) ? (now.mayUse as unknown[]) : null;
    if (was !== null && is === null) hits.push(`rules.json group boundary lifted: ${id}`);
    else if (was !== null && is !== null)
      for (const x of is)
        if (typeof x === "string" && !was.includes(x)) hits.push(`rules.json ${id} may now use ${x}`);
    // A `mayNotUse` entry dropped, or `mayUseMatch: any` added, lets more targets through.
    const deny = g.mayUseMatch === "any" && Array.isArray(g.mayNotUse) ? (g.mayNotUse as unknown[]) : [];
    const denyNow = Array.isArray(now.mayNotUse) ? (now.mayNotUse as unknown[]) : [];
    for (const x of deny)
      if (typeof x === "string" && !denyNow.includes(x)) hits.push(`rules.json ${id} may now use ${x}`);
    // A deny-only group (`mayUse` null, denies read with `mayUseMatch: any`) that loses `any` stops denying anything.
    if (was === null && deny.length > 0 && is === null && now.mayUseMatch !== "any")
      hits.push(`rules.json group boundary lifted: ${id}`);
    if (g.mayUseMatch !== "any" && now.mayUseMatch === "any") hits.push(`rules.json ${id} mayUseMatch any`);
    // A group's `mode` of block that is gone or warn in the head is a block turned down.
    if (g.mode === "block" && (now.mode === undefined || now.mode === "warn"))
      hits.push(`rules.json ${id} mode block -> warn`);
  }
  // A forbid, judgment or lint rule removed: its id is gone from the head's lists.
  const ruleIds = (v: Record<string, unknown>): Set<string> => {
    const ids = new Set<string>();
    for (const key of ["forbid", "judgment", "lint"] as const) {
      const list = v[key];
      if (Array.isArray(list)) for (const r of list) if (isObj(r) && typeof r.id === "string") ids.add(r.id);
    }
    return ids;
  };
  const headIds = ruleIds(h);
  for (const id of ruleIds(b)) if (!headIds.has(id)) hits.push(`rules.json rule removed: ${id}`);
  // An `imports` entry dropped from a forbid rule that is still there narrows what the rule catches.
  const importsOf = (v: Record<string, unknown>): Map<string, unknown[]> => {
    const m = new Map<string, unknown[]>();
    if (Array.isArray(v.forbid))
      for (const r of v.forbid)
        if (isObj(r) && typeof r.id === "string" && Array.isArray(r.imports)) m.set(r.id, r.imports);
    return m;
  };
  const headImports = importsOf(h);
  for (const [id, list] of importsOf(b)) {
    const now = headImports.get(id) ?? (headIds.has(id) ? [] : undefined);
    if (now === undefined) continue;
    for (const x of list)
      if (typeof x === "string" && !now.includes(x))
        hits.push(`rules.json ${id} no longer forbids import ${x}`);
  }
  // A syntax pattern that is changed or gone, on a rule that is still there, can no longer catch what it did.
  const patternsOf = (v: Record<string, unknown>): Map<string, string> => {
    const m = new Map<string, string>();
    if (Array.isArray(v.forbid))
      for (const r of v.forbid)
        if (isObj(r) && typeof r.id === "string" && isObj(r.pattern))
          m.set(r.id, canonicalJson([r.pattern.lang, r.pattern.rule]));
    return m;
  };
  const headPatterns = patternsOf(h);
  for (const [id, was] of patternsOf(b))
    if (headIds.has(id) && headPatterns.get(id) !== was) hits.push(`rules.json ${id} pattern changed`);
  const checks = (v: Record<string, unknown>): Record<string, unknown> => (isObj(v.checks) ? v.checks : {});
  const bc = checks(b);
  const hc = checks(h);
  // A check missing from the file reads as its default: `warn` for the older checks, `off` for `size`, so adding
  // `size: off` to a base without it is no weakening, and dropping a base `size: warn` is the same as turning it off.
  const baseValue = (k: string): unknown => bc[k] ?? (OFF_BY_DEFAULT.includes(k) ? "off" : "warn");
  for (const [k, v] of Object.entries(hc))
    if (v === "off" && baseValue(k) !== "off") hits.push(`rules.json checks.${k} off`);
  for (const k of OFF_BY_DEFAULT)
    if (bc[k] !== undefined && bc[k] !== "off" && hc[k] === undefined)
      hits.push(`rules.json checks.${k} off`);
  // Rank off 0, warn 1, block 2, a missing key read as warn: a block turned down to warn (off has its own hit above).
  for (const k of LOWERABLE_CHECKS)
    if (bc[k] === "block" && (hc[k] === undefined || hc[k] === "warn"))
      hits.push(`rules.json checks.${k} block -> warn`);
  return [
    ...hits.map((what) => ({ line: 0, what: clean(what) })),
    ...loosenedLimits(b, h).map((what) => ({ line: 0, what: clean(what), soft: true as const })),
  ];
}

const isIgnoreFile = (p: string): boolean =>
  p === ".codeplumb/ignore.json" || p.endsWith("/.codeplumb/ignore.json");

/** The globs of an ignore.json text (any entry with a string `glob`); empty when it does not parse. */
function ignoreGlobs(text: string | undefined): string[] {
  const j = parseJson(text);
  if (!isObj(j) || !Array.isArray(j.entries)) return [];
  const out: string[] = [];
  for (const e of j.entries) if (isObj(e) && typeof e.glob === "string") out.push(e.glob);
  return out;
}

/** `.codeplumb/ignore.json`: an entry added (it stops indexing files, so it can hide a finding), against the base. */
function weakenedIgnores(baseText: string | undefined, headText: string): SuppressionHit[] {
  const was = new Set(ignoreGlobs(baseText));
  return ignoreGlobs(headText)
    .filter((g) => !was.has(g))
    .sort()
    .map((g) => ({ line: 0, what: clean(`ignore.json entry added: ${g}`) }));
}

/**
 * A file the turn edited that an ignore.json entry added in the same turn now covers (the head's globs match it and
 * the base's did not): the agent may have ignored the file to dodge a finding. Pure; `path` is repo-relative.
 */
export function ignoredThisTurn(
  baseText: string | undefined,
  headText: string | undefined,
  path: string,
): SuppressionHit[] {
  if (headText === undefined || isIgnoreFile(path)) return [];
  const was = ignoreGlobs(baseText);
  const hit = ignoreGlobs(headText).find((g) => !was.includes(g) && matchesAny([g], path));
  return hit === undefined ? [] : [{ line: 0, what: clean(`edited file now ignored by ${hit}`) }];
}

/** Names `key` is set to off by, in a JSON-ish or JS config: `"rule": "off"`, `rule: 0`, `"rule": ["off"]`. */
function offSet(text: string | undefined, re: RegExp): Set<string> {
  const out = new Set<string>();
  if (text === undefined) return out;
  for (const m of text.matchAll(re)) if (m[1] !== undefined) out.add(m[1]);
  return out;
}
// The lookbehind starts a match only at the start of a name, and `(?:\[\s*)?` keeps the quantifiers from overlapping.
const ESLINT_OFF = /(?<![@\w/.-])["']?([@\w/.-]+)["']?\s*:\s*(?:\[\s*)?(?:["']off["']|0)(?![\w.])/g;
const BIOME_OFF = /"([\w/-]+)"\s*:\s*(?:\{\s*"level"\s*:\s*)?"off"/g;

function newlyOff(
  baseText: string | undefined,
  headText: string,
  re: RegExp,
  label: string,
): SuppressionHit[] {
  const was = offSet(baseText, re);
  return [...offSet(headText, re)]
    .filter((r) => !was.has(r))
    .sort()
    .map((r) => ({ line: 0, what: clean(`${label} rule ${r} off`) }));
}

/** `"strict": true` to `false`, and the same for `noImplicitAny`, line by line (tsconfig allows comments). */
function weakenedTsconfig(baseText: string | undefined, headText: string): SuppressionHit[] {
  if (baseText === undefined) return [];
  const flag = (t: string, k: string): string | undefined =>
    [...t.matchAll(new RegExp(`"${k}"\\s*:\\s*(true|false)`, "g"))].at(-1)?.[1];
  const hits: SuppressionHit[] = [];
  for (const k of ["strict", "noImplicitAny"])
    if (flag(baseText, k) === "true" && flag(headText, k) === "false")
      hits.push({ line: 0, what: `tsconfig ${k} true to false` });
  return hits;
}

/** The tokens of every list under one of `keys` in an ini/toml file: `ignore = E501, W503` or a multi-line array. */
function listTokens(text: string | undefined, keys: RegExp): Set<string> {
  const out = new Set<string>();
  if (text === undefined) return out;
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const m = keys.exec(lines[i] ?? "");
    if (!m) continue;
    let region = (lines[i] ?? "").slice(m[0].length);
    const open = region.includes("[") && !region.includes("]");
    let j = i + 1;
    // A toml array runs to its `]`; an ini value continues on indented lines.
    while (j < lines.length && (open ? !region.includes("]") : /^\s+\S/.test(lines[j] ?? "")))
      region += `\n${lines[j++]}`;
    for (const t of region.split(/[\s,"'[\]]+/)) if (t !== "" && !t.startsWith("#")) out.add(t);
  }
  return out;
}
const PY_IGNORE = /^\s*(?:extend-)?(?:per-file-)?ignores?\s*[=:]|^\s*disable\s*[=:]/;

/** `disable:` list of `.golangci.yml`: inline `[a, b]` or `- a` items under it. */
function yamlDisable(text: string | undefined): Set<string> {
  const out = new Set<string>();
  if (text === undefined) return out;
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const m = /^(\s*)disable\s*:(.*)$/.exec(lines[i] ?? "");
    if (!m) continue;
    for (const t of (m[2] ?? "")
      .trimStart()
      .replace(/#.*/, "")
      .split(/[\s,[\]"']+/))
      if (t !== "") out.add(t);
    for (let j = i + 1; j < lines.length; j++) {
      const l = lines[j] ?? "";
      const item = /^(\s*)-\s*(\S+)/.exec(l);
      if (item && (item[1]?.length ?? 0) >= (m[1]?.length ?? 0))
        out.add((item[2] ?? "").replace(/["']/g, ""));
      else if (l.trim() !== "" && !l.trim().startsWith("#")) break;
    }
  }
  return out;
}

function grown(was: Set<string>, now: Set<string>, label: string): SuppressionHit[] {
  return [...now]
    .filter((t) => !was.has(t))
    .sort()
    .map((t) => ({ line: 0, what: clean(`${label} ignore list gained ${t}`) }));
}

/** Rule files the check compares against the base (also recorded in the batch when edited). */
export function isRuleFile(path: string): boolean {
  const name = base(path);
  return (
    isRulesJson(path) ||
    isIgnoreFile(path) ||
    /^\.eslintrc/.test(name) ||
    /^eslint\.config\./.test(name) ||
    /^tsconfig[^/]*\.json$/.test(name) ||
    /^biome\.jsonc?$/.test(name) ||
    name === "pyproject.toml" ||
    name === "setup.cfg" ||
    name === ".flake8" ||
    /^\.golangci\.ya?ml$/.test(name)
  );
}

function weakened(baseText: string | undefined, headText: string, path: string): SuppressionHit[] {
  const name = base(path);
  if (isRulesJson(path)) return weakenedRules(baseText, headText);
  if (isIgnoreFile(path)) return weakenedIgnores(baseText, headText);
  if (/^\.eslintrc/.test(name) || /^eslint\.config\./.test(name))
    return newlyOff(baseText, headText, ESLINT_OFF, "eslint");
  if (/^tsconfig[^/]*\.json$/.test(name)) return weakenedTsconfig(baseText, headText);
  if (/^biome\.jsonc?$/.test(name)) return newlyOff(baseText, headText, BIOME_OFF, "biome");
  if (name === "pyproject.toml" || name === "setup.cfg" || name === ".flake8")
    return grown(listTokens(baseText, PY_IGNORE), listTokens(headText, PY_IGNORE), name);
  if (/^\.golangci\.ya?ml$/.test(name)) return grown(yamlDisable(baseText), yamlDisable(headText), name);
  return [];
}

/**
 * The suppressions the head adds and the rule files it weakens, against the base text of the same file (spec section
 * 14). `baseText` is undefined when the file is new; `headText` is undefined when it is gone. Line based; a JSON
 * parse only for rules.json. `moved` are the casts of this file that came from another file of the same change
 * (`movedCasts`). Pure.
 */
export function detectSuppressions(
  baseText: string | undefined,
  headText: string | undefined,
  path: string,
  moved: readonly Cast[] = [],
): SuppressionHit[] {
  if (headText === undefined)
    return baseText !== undefined && isTestFilePath(path) ? [{ line: 0, what: "test file deleted" }] : [];
  return [
    ...addedOccurrences(baseText, headText, path, moved),
    ...weakened(baseText, headText, path),
    ...removedTests(baseText, headText, path),
  ];
}
