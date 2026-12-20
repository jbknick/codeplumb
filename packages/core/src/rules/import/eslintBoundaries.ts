import {
  buildGroups,
  type DraftGroup,
  detectFiles,
  findEntries,
  isObject,
  readConfigTree,
  show,
  stringList,
} from "./shared.js";
import type { ImportResult, RuleImporter } from "./types.js";

const FILES = [
  ".eslintrc.json",
  ".eslintrc",
  ".eslintrc.js",
  ".eslintrc.cjs",
  "eslint.config.js",
  "eslint.config.mjs",
  "eslint.config.cjs",
  "eslint.config.ts",
  "eslint.config.mts",
  "package.json",
];
const FLAT = /^eslint\.config\./;

interface Element {
  type: string;
  globs: string[];
  /** The descriptor can match several elements (a `*` in the pattern, `capture`, file mode): imports between them. */
  multi: boolean;
}

/** An element pattern is a glob; `folder` mode (the default) matches the folder, so the group takes what is below it. */
function elementGlobs(pattern: string, mode: unknown): string {
  const p = pattern.replace(/^\.\//, "").replace(/\/+$/, "");
  if (mode === "file" || mode === "full" || p.endsWith("**")) return p;
  return `${p}/**`;
}

function readElements(entries: [string, unknown][], warnings: string[]): Element[] {
  const out: Element[] = [];
  for (const [, v] of entries) {
    if (!Array.isArray(v)) continue;
    for (const el of v) {
      if (!isObject(el) || typeof el.type !== "string" || el.type === "") continue;
      const patterns = typeof el.pattern === "string" ? [el.pattern] : stringList(el.pattern);
      if (patterns.length === 0) {
        warnings.push(`element ${show(el.type)}: no pattern, skipped`);
        continue;
      }
      const multi =
        patterns.length > 1 ||
        patterns.some((p) => /[*{([]/.test(p)) ||
        el.mode === "file" ||
        el.mode === "full" ||
        (Array.isArray(el.capture) && el.capture.length > 0);
      out.push({ type: el.type, globs: patterns.map((p) => elementGlobs(p, el.mode)), multi });
    }
  }
  return out;
}

const hasTemplate = (s: string): boolean => s.includes("${") || s.includes("{{");

/** The options object of a rule setting `["error", {...}]` or `[2, {...}]`; undefined when it has none or is off. */
function ruleOptions(setting: unknown): Record<string, unknown> | undefined {
  if (!Array.isArray(setting)) return undefined;
  const level = setting[0];
  if (level === "off" || level === 0) return undefined;
  const opts = setting[1];
  return isObject(opts) ? opts : undefined;
}

/** A template that names the importing element's own type (`${from.type}`, `{{from.element.type}}`): the same group. */
const SELF = /^(?:\$\{\s*(?:from|file)\.type\s*\}|\{\{\s*from\.element\.(?:type|types\.\[0\])\s*\}\})$/;

/** `*` globs only, linear: prefix, suffix and the middle pieces in order. */
function globMatch(pattern: string, s: string): boolean {
  if (!pattern.includes("*")) return pattern === s;
  const pieces = pattern.split("*");
  const prefix = pieces[0] as string;
  const suffix = pieces[pieces.length - 1] as string;
  if (s.length < prefix.length + suffix.length || !s.startsWith(prefix) || !s.endsWith(suffix)) return false;
  const end = s.length - suffix.length;
  let at = prefix.length;
  for (const m of pieces.slice(1, -1).filter((x) => x !== "")) {
    const i = s.indexOf(m, at);
    if (i < 0 || i + m.length > end) return false;
    at = i + m.length;
  }
  return true;
}

const SELECTOR_KEYS = ["type", "types", "element", "file", "module", "from", "to", "target", "dependency"];
/** `["helper", { family: "data" }]`: a type pattern and captured values (an object with selector keys is a selector). */
const isTuple = (v: unknown): v is [string, Record<string, unknown>] =>
  Array.isArray(v) &&
  v.length === 2 &&
  typeof v[0] === "string" &&
  isObject(v[1]) &&
  !SELECTOR_KEYS.some((k) => k in (v[1] as object));

/** What a selector matches, among the element types: all of them (`any`) or a set; `widened` lists conditions ignored. */
type Res = { types: Set<string> | "any"; widened: string[] } | { fail: string };
const failed = (r: Res): r is { fail: string } => "fail" in r;

/** Element-selector keys (modern, flat and legacy) that narrow a match by more than the type. */
const TYPE_KEYS = new Set(["type", "types"]);

/** One type pattern (micromatch: `a|b`, `*`, a leading `!`) against the known types; `from` resolves a self template. */
function patternTypes(pattern: string, types: string[], from: string, unknown: string[]): Res {
  if (hasTemplate(pattern)) {
    return SELF.test(pattern.trim())
      ? { types: new Set([from]), widened: [] }
      : { fail: `template ${show(pattern)}` };
  }
  const neg = pattern.startsWith("!");
  const body = neg ? pattern.slice(1) : pattern;
  if (/[()[\]{}?+@!]/.test(body) || (neg && body.includes("|"))) return { fail: `pattern ${show(pattern)}` };
  const alts = body.split("|");
  const hit = new Set(types.filter((t) => alts.some((a) => globMatch(a, t))));
  for (const a of alts) if (!a.includes("*") && !types.includes(a)) unknown.push(a);
  return { types: neg ? new Set(types.filter((t) => !hit.has(t))) : hit, widened: [] };
}

const union = (rs: Res[]): Res => {
  const types = new Set<string>();
  const widened: string[] = [];
  for (const r of rs) {
    if (failed(r)) return r;
    widened.push(...r.widened);
    if (r.types === "any") return { types: "any", widened };
    for (const t of r.types) types.add(t);
  }
  return { types, widened };
};

/** A selector in any of the plugin's forms: string, tuple, flat element selector, entity selector, or an array of them. */
function resolve(sel: unknown, types: string[], from: string, unknown: string[]): Res {
  if (sel === undefined || sel === null) return { types: "any", widened: [] };
  if (typeof sel === "string") return patternTypes(sel, types, from, unknown);
  if (Array.isArray(sel)) {
    if (isTuple(sel)) {
      const r = patternTypes(sel[0], types, from, unknown);
      return failed(r) ? r : { types: r.types, widened: ["captured values"] };
    }
    return union(sel.map((x) => resolve(x, types, from, unknown)));
  }
  if (!isObject(sel)) return { fail: "a selector it cannot read" };
  const widened: string[] = [];
  let el: Record<string, unknown> = sel;
  if ("element" in sel || "file" in sel || "module" in sel) {
    for (const k of ["file", "module"]) if (k in sel) widened.push(`${k} selector`);
    if (!isObject(sel.element)) return { fail: "a selector with no element type" };
    el = sel.element;
  }
  for (const k of Object.keys(el)) if (!TYPE_KEYS.has(k)) widened.push(`${k} condition`);
  if (el.type === null || el.types === null) return { fail: "a null element type" };
  const t = el.type ?? el.types;
  if (t === undefined) {
    return widened.length === 0 ? { types: "any", widened } : { fail: "a selector with no element type" };
  }
  if (typeof t !== "string" && !(Array.isArray(t) && t.every((x) => typeof x === "string")))
    return { fail: "a type query it cannot read" };
  const r = union((Array.isArray(t) ? t : [t]).map((x) => patternTypes(x as string, types, from, unknown)));
  return failed(r) ? r : { types: r.types, widened: [...widened, ...r.widened] };
}

const has = (r: { types: Set<string> | "any" }, t: string): boolean => r.types === "any" || r.types.has(t);
const isAny = (v: unknown): boolean =>
  v === undefined || v === "*" || (isObject(v) && Object.keys(v).length === 0);
const metadata = (v: unknown): boolean =>
  !(isAny(v) || (isObject(v) && Object.entries(v).every(([k, x]) => (k === "kind" ? x === "*" : false))));

interface Item {
  /** Every selector a source must match (policy level and effect level). */
  from: unknown[];
  to: unknown[];
}
interface Effect {
  allow: boolean;
  items: Item[];
  /** A condition on the dependency itself (kind, relationship, source) that the groups cannot hold. */
  dep?: string;
}
const DEP = "a dependency kind, relationship or source condition";

/** Splits a policy of `policies` / `rules` into its allow and disallow effects, in the plugin's several forms. */
function effects(p: Record<string, unknown>): Effect[] {
  const out: Effect[] = [];
  const kind = p.importKind;
  const depFail = !isAny(kind) || metadata(p.dependency) ? DEP : undefined;
  for (const allow of [true, false]) {
    const eff = p[allow ? "allow" : "disallow"];
    if (eff === undefined) continue;
    const list = Array.isArray(eff) && !isTuple(eff) ? eff : [eff];
    const items: Item[] = [];
    let dep = depFail;
    for (const it of list) {
      const nested = isObject(it) && ("from" in it || "to" in it || "target" in it || "dependency" in it);
      if (nested) {
        const d = it as Record<string, unknown>;
        if (metadata(d.dependency)) dep ??= DEP;
        items.push({
          from: [p.from, d.from].filter((x) => x !== undefined),
          to: [p.to ?? p.target, d.to ?? d.target].filter((x) => x !== undefined),
        });
      } else {
        // The legacy form: the effect lists the elements the dependency goes to.
        items.push({
          from: [p.from].filter((x) => x !== undefined),
          to: [p.to ?? p.target, it].filter((x) => x !== undefined),
        });
      }
    }
    out.push({ allow, items, ...(dep === undefined ? {} : { dep }) });
  }
  return out;
}

/** The groups each source type may use, by one rule's options: `undefined` for a type whose limits cannot be read. */
function limits(
  opts: Record<string, unknown>,
  key: string,
  types: string[],
  file: string,
  warnings: string[],
  multi: Set<string>,
): Map<string, Set<string> | null> {
  // The plugin disallows what no policy matches unless `default` is `allow`, for both rule names.
  const allowByDefault = opts.default === "allow";
  const policies = Array.isArray(opts.policies) ? opts.policies : Array.isArray(opts.rules) ? opts.rules : [];
  const lost = new Set<string>();
  const unknown: string[] = [];
  const touched = new Map<string, boolean>(types.map((t) => [t, false]));
  const state = new Map<string, Map<string, boolean>>(
    types.map((t) => [t, new Map(types.map((x) => [x, allowByDefault]))]),
  );
  policies.forEach((p, n) => {
    if (!isObject(p)) return;
    const at = `${file}: ${key} policy ${n}`;
    const A = new Map<string, Set<string>>();
    const D = new Map<string, Set<string>>();
    // One line per reason, listing every group it takes the limits from.
    const gone = new Map<string, string[]>();
    const loseAll = (why: string, only?: string[]): void => {
      for (const t of only ?? types) {
        if (lost.has(t)) continue;
        lost.add(t);
        gone.set(why, [...(gone.get(why) ?? []), t]);
      }
    };
    const effs = effects(p);
    if (effs.length === 0) {
      loseAll("it has no allow or disallow");
      return;
    }
    for (const t of types) {
      for (const e of effs) {
        const bag = e.allow ? A : D;
        for (const item of e.items) {
          const froms = item.from.map((f) => resolve(f, types, t, unknown));
          const tos = item.to.map((x) => resolve(x, types, t, unknown));
          const bad = [...froms, ...tos].find(failed) as { fail: string } | undefined;
          const widened = [...froms, ...tos].flatMap((r) => (failed(r) ? [] : r.widened));
          if (bad !== undefined || (e.dep !== undefined && !e.allow)) {
            // An unreadable `from` could cover any type; an unreadable target only the types that match the `from`.
            const fromBad = froms.some(failed);
            if (fromBad || froms.every((f) => failed(f) || has(f, t)))
              loseAll(bad?.fail ?? `${e.dep} in a disallow`, fromBad ? undefined : [t]);
            continue;
          }
          if (!froms.every((f) => !failed(f) && has(f, t))) continue;
          if (e.dep !== undefined) widened.push(e.dep);
          if (widened.length > 0) {
            if (!e.allow) {
              loseAll(`${[...new Set(widened)].join(", ")} in a disallow`, [t]);
              continue;
            }
            warnings.push(
              `${at}: ${[...new Set(widened)].join(", ")} ignored, so it allows more than the config`,
            );
          }
          const set = bag.get(t) ?? new Set<string>();
          const joined = tos.every((x) => !failed(x)) ? tos : [];
          for (const x of types) if (joined.every((r) => !failed(r) && has(r, x))) set.add(x);
          bag.set(t, set);
        }
      }
    }
    for (const [why, ts] of gone)
      warnings.push(`${at} not imported (${why}); no limits for ${ts.map(show).join(", ")}`);
    for (const t of types) {
      const row = state.get(t) as Map<string, boolean>;
      for (const x of A.get(t) ?? []) {
        row.set(x, true);
        touched.set(t, true);
      }
      for (const x of D.get(t) ?? []) {
        row.set(x, false);
        touched.set(t, true);
      }
    }
  });
  for (const u of new Set(unknown)) warnings.push(`${file}: unknown element ${show(u)} in a ${key} policy`);
  const out = new Map<string, Set<string> | null>();
  for (const t of types) {
    if (lost.has(t) || (!touched.get(t) && allowByDefault)) {
      out.set(t, null);
      continue;
    }
    const row = state.get(t) as Map<string, boolean>;
    // A group may always use itself, but the plugin checks imports between two elements of one type.
    if (multi.has(t) && row.get(t) === false)
      warnings.push(`${file}: imports between ${show(t)} elements are not checked (${key} disallows them)`);
    out.set(t, new Set(types.filter((x) => x !== t && row.get(x) === true)));
  }
  return out;
}

const isOff = (x: unknown): boolean => {
  const level = Array.isArray(x) ? x[0] : x;
  return level === "off" || level === 0;
};

/**
 * The base settings of the given rules in a config. A setting under `overrides`, or in a flat-config entry with
 * `files`, `excludedFiles` or `ignores`, applies to some files and replaces the base there (also `"off"`, a broad glob
 * or a later entry): it is not applied, and one warning names its files. Of unscoped settings of one rule the last
 * wins, as in ESLint; when that one is `"off"` the rule is off and nothing is imported from it.
 */
function ruleSettings(tree: unknown, keys: string[], file: string, warnings: string[]): [string, unknown][] {
  const base = new Map<string, unknown>();
  const list = (v: unknown): string[] =>
    typeof v === "string" ? [v] : Array.isArray(v) ? v.flat(Number.POSITIVE_INFINITY).map(String) : [];
  const visit = (v: unknown, scope: string | undefined, depth: number): void => {
    if (depth > 20 || v === null || typeof v !== "object") return;
    if (Array.isArray(v)) {
      for (const x of v) visit(x, scope, depth + 1);
      return;
    }
    const o = v as Record<string, unknown>;
    let here = scope;
    if ("files" in o || "excludedFiles" in o || "ignores" in o) {
      const f = list(o.files).map(show).join(", ");
      const x = [...list(o.excludedFiles), ...list(o.ignores)].map(show).join(", ");
      here = `${f === "" ? "all files" : `files ${f}`}${x === "" ? "" : ` (excluding ${x})`}`;
    }
    for (const [k, x] of Object.entries(o)) {
      if (keys.includes(k)) {
        if (here !== undefined) {
          warnings.push(
            `${file}: ${k} ${isOff(x) ? "turned off" : "options"} for ${here} not applied: it replaces the base setting there, so the limits are the base options only`,
          );
        } else base.set(k, x);
      }
      visit(x, here, depth + 1);
    }
  };
  visit(tree, undefined, 0);
  const out: [string, unknown][] = [];
  for (const [k, x] of base) {
    if (isOff(x)) warnings.push(`${file}: ${k} is turned off, nothing imported from it`);
    else out.push([k, x]);
  }
  return out;
}

function importFile(file: string, root: string): ImportResult {
  const warnings: string[] = [];
  const { tree, unreadable, warning } = readConfigTree(root, file, "eslintConfig");
  const flat = FLAT.test(file);
  const manual = (why: string): ImportResult => ({
    groups: [],
    warnings: [
      `${file}: ${flat ? "flat config needs manual import" : why}`,
      ...(warning === undefined ? [] : [`${file}: ${warning}`]),
    ],
  });
  if (unreadable || tree === undefined) return manual("could not read the config");

  const elements = readElements(
    findEntries(tree, (k) => k === "boundaries/elements"),
    warnings,
  );
  if (elements.length === 0) return manual("no boundaries/elements found");
  const byType = new Map<string, Element>();
  for (const e of elements) {
    if (byType.has(e.type))
      warnings.push(`${file}: element type ${show(e.type)} is described twice, only the first is imported`);
    else byType.set(e.type, e);
  }
  const types = [...byType.keys()];
  const multi = new Set(types.filter((t) => byType.get(t)?.multi));

  const RULES = ["boundaries/dependencies", "boundaries/element-types"];
  const optionSets = ruleSettings(tree, RULES, file, warnings)
    .map(([k, s]) => [k, ruleOptions(s)] as const)
    .filter((o): o is readonly [string, Record<string, unknown>] => o[1] !== undefined);
  if (optionSets.length === 0)
    warnings.push(
      `${file}: no boundaries/dependencies or boundaries/element-types rule, groups have no mayUse`,
    );

  // Several rules (the alias and its successor): a group may use what every one of them allows.
  const mayUse = new Map<string, Set<string> | null>(types.map((t) => [t, null]));
  for (const [key, opts] of optionSets) {
    const one = limits(opts, key, types, file, warnings, multi);
    for (const t of types) {
      const a = mayUse.get(t) ?? null;
      const b = one.get(t) ?? null;
      mayUse.set(t, a === null ? b : b === null ? a : new Set([...a].filter((x) => b.has(x))));
    }
  }
  if (optionSets.length > 0) {
    for (const t of types)
      if (mayUse.get(t)?.size === 0)
        warnings.push(`${file}: ${show(t)} may use no other element: no policy of the rule allows one`);
  }

  const drafts: DraftGroup[] = types.map((t) => ({
    key: t,
    name: t,
    globs: (byType.get(t) as Element).globs,
    mayUse: mayUse.get(t) === null ? null : [...(mayUse.get(t) as Set<string>)],
  }));
  const groups = buildGroups("eslint-boundaries", drafts, warnings);
  return { groups, warnings: [...new Set(warnings)] };
}

/**
 * eslint-plugin-boundaries: `boundaries/elements` become groups; `boundaries/dependencies` (and its deprecated alias
 * `boundaries/element-types`) policies become `mayUse`, when they can be read exactly.
 */
export const eslintBoundaries: RuleImporter = {
  id: "eslint-boundaries",
  detect: (root) => [
    ...detectFiles(
      root,
      FILES.slice(0, -1),
      /boundaries\/(?:elements|element-types|dependencies)|eslint-plugin-boundaries/,
    ),
    ...detectFiles(
      root,
      ["package.json"],
      /"eslintConfig"[\s\S]*boundaries\/(?:elements|element-types|dependencies)/,
    ),
  ],
  import: importFile,
};
