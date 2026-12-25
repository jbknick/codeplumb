import { matchesAny } from "../config/index.js";
import { cleanUntrustedText } from "../text/untrusted.js";

/**
 * A suppression the head adds or a rule file it weakens, against the base (spec section 14, "Suppressions"). `line`
 * is the 1-based line in the head, or 0 for a hit that is not on one line (a deleted test file, a weakened rule file).
 * `what` is plain, cleaned text.
 */
export interface SuppressionHit {
  line: number;
  what: string;
  /** Set on a type escape or removed tests: a warning that never blocks, whatever `checks.suppressions` says. */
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
const TEST_MODIFIERS = "concurrent|sequential|fails|each";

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
      // prose ("as any other") is no hit. A match in a comment or a string literal on its line is none either.
      {
        re: /\bas any(?=\s*(?:$|[);,[\]}.>|&=:?]|\/[/*]|(?:as|satisfies)\b))/g,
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
  if (name.startsWith("test_") && name.length >= "test_.py".length && name.endsWith(".py")) return true;
  return p.endsWith("Test.java") || p.endsWith("Tests.cs");
}

/** A `'` that is an apostrophe: after a letter, digit, `_` or `$` (`Don't`), or after `}`, `)` or `]` and before a letter (`{name}'s`). */
function isApostrophe(line: string, i: number): boolean {
  const before = line[i - 1] ?? "";
  if (/[\w$]/.test(before)) return true;
  return /[})\]]/.test(before) && /[A-Za-z]/.test(line[i + 1] ?? "");
}

/**
 * For each column of one line, whether it is code (not inside a comment or a string literal). One linear scan that
 * knows `'` and `"` strings with backslash escapes, `//` to the end of the line, and `/* ... *\/` on the line (a
 * block comment that starts and does not end on the line is comment to its end); a line that starts with `//` or `*`
 * is all comment. When the scan is unsure the text is code: a backtick opens no string: between two backticks on the line
 * nothing is read as a comment or a string (`${}` is not parsed), an unclosed backtick leaves the rest of the line as code, and the line that closes a template is code, a quote with no closing quote on the line opens nothing, and a `'` right
 * after a letter, digit, `_` or `$` (`Don't`), or after `}`, `)` or `]` and before a letter (`{name}'s`), is an apostrophe, not a string. Not understood, so read as code or as
 * string by the same rules: regex literals (`/"/` is a lone quote and so code; `/'.*'/` reads as a string), and a
 * block-comment middle line that does not start with `*` (code).
 */
function codeColumns(line: string): boolean[] {
  const code: boolean[] = new Array(line.length).fill(true);
  const lead = line.trimStart();
  if (lead.startsWith("//") || lead.startsWith("*")) return code.fill(false);
  const noClose = new Set<string>(); // a quote character with no closing one after some point: the later ones have none either
  let block = false;
  let template = false; // between two backticks on the line: nothing is read as a comment or a string
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (template) {
      if (c === "\\") i++;
      else if (c === "`") template = false;
    } else if (block) {
      code[i] = false;
      if (c === "*" && line[i + 1] === "/") {
        code[++i] = false;
        block = false;
      }
    } else if (c === "`") {
      template = true;
    } else if ((c === "'" || c === '"') && !noClose.has(c) && !(c === "'" && isApostrophe(line, i))) {
      let j = i + 1;
      while (j < line.length && line[j] !== c) j += line[j] === "\\" ? 2 : 1;
      if (j >= line.length) noClose.add(c);
      else {
        for (let k = i; k <= j; k++) code[k] = false;
        i = j;
      }
    } else if (c === "/" && line[i + 1] === "/") {
      for (let j = i; j < line.length; j++) code[j] = false;
      break;
    } else if (c === "/" && line[i + 1] === "*") {
      block = true;
      code[i] = false;
      code[++i] = false;
    }
  }
  return code;
}

interface Occurrence {
  what: string;
  line: number;
  text: string;
  soft: boolean;
}

function occurrences(text: string, path: string): Occurrence[] {
  const fams = FAMILIES.filter((f) => f.files.test(path));
  if (fams.length === 0) return [];
  const out: Occurrence[] = [];
  const inTest = isTestFilePath(path);
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i] ?? "";
    const trimmed = l.trim(); // once per line: a line with many matches shares it
    let columns: boolean[] | undefined; // `codeColumns`, only for a line with a match of a `codeOnly` pattern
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
// A dotted form (`it.skip(`, `test.each(`) is a test case too, so skipping a test is not also a removed one.
const TEST_CASE = new RegExp(`(?<![\\w.$])(?:it|test)(?:\\.(?:skip|todo|only|${TEST_MODIFIERS}))*\\(`, "g");
const ASSERTION = /(?<![\w.$])(?:expect(?:\.soft)?|assert(?:\.\w{1,40})?)\(/g;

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
function addedOccurrences(baseText: string | undefined, headText: string, path: string): SuppressionHit[] {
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
    const extra = occ.length - (baseCount.get(what) ?? 0);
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
    const chosen = [...fresh, ...old.reverse()].slice(0, extra);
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

/** `.codeplumb/rules.json`: a group removed, a check or group mode lowered from block, a `mayUse` entry added (or a boundary lifted), a check turned `off`. */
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
  // A forbid or judgment rule removed: its id is gone from the head's lists.
  const ruleIds = (v: Record<string, unknown>): Set<string> => {
    const ids = new Set<string>();
    for (const key of ["forbid", "judgment"] as const) {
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
  const checks = (v: Record<string, unknown>): Record<string, unknown> => (isObj(v.checks) ? v.checks : {});
  const bc = checks(b);
  const hc = checks(h);
  // A check missing from the file reads as its default: `warn` for the older checks, `off` for `size`, so adding
  // `size: off` to a base without it is no weakening, and dropping a base `size: warn` is the same as turning it off.
  // The `size` limits (`maxLines`, `minGrowth`) are not compared: like the other numeric settings, they are not a switch.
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
  return hits.map((what) => ({ line: 0, what: clean(what) }));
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
    path === ".codeplumb/rules.json" ||
    path.endsWith("/.codeplumb/rules.json") ||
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
  if (path === ".codeplumb/rules.json" || path.endsWith("/.codeplumb/rules.json"))
    return weakenedRules(baseText, headText);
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
 * parse only for rules.json. Pure.
 */
export function detectSuppressions(
  baseText: string | undefined,
  headText: string | undefined,
  path: string,
): SuppressionHit[] {
  if (headText === undefined)
    return baseText !== undefined && isTestFilePath(path) ? [{ line: 0, what: "test file deleted" }] : [];
  return [
    ...addedOccurrences(baseText, headText, path),
    ...weakened(baseText, headText, path),
    ...removedTests(baseText, headText, path),
  ];
}
