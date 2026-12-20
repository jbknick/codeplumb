import {
  buildGroups,
  type DraftGroup,
  denyOnly,
  detectFiles,
  isObject,
  readConfigTree,
  show,
} from "./shared.js";
import type { ImportResult, RuleImporter } from "./types.js";

const FILES = [
  ".dependency-cruiser.json",
  ".dependency-cruiser.js",
  ".dependency-cruiser.cjs",
  ".dependency-cruiser.mjs",
];
const LITERAL = /^[A-Za-z0-9_@.\-/]*$/;
/** Most globs one path regex may expand to, and most from x to pairs one rule may add. */
const MAX_EXPANSION = 50;
const MAX_PAIRS = 500;

/**
 * A dependency-cruiser path regex as a glob, for the common shapes only: literal path segments, `.*`, `[^/]+`,
 * `(a|b)` and a leading `^` or trailing `$`. Null for anything else.
 */
export function regexToGlob(re: string): string | null {
  let s = re;
  const anchored = s.startsWith("^");
  if (anchored) s = s.slice(1);
  const exact = s.endsWith("$") && !s.endsWith("\\$");
  if (exact) s = s.slice(0, -1);
  let out = "";
  for (let i = 0; i < s.length; ) {
    const rest = s.slice(i);
    const star = /^\(?\[\^\/\][+*]\)?/.exec(rest);
    const alt = /^\((?:\?:)?([A-Za-z0-9_@.\-/|\\]+)\)/.exec(rest);
    if (rest.startsWith(".*")) {
      // `.*\.ts` is any file ending in `.ts` at any depth: `**/*.ts`, not `**.ts`.
      const next = rest.charAt(2);
      const segmentStart = out === "" || out.endsWith("/");
      out += segmentStart && next !== "" && next !== "/" ? "**/*" : "**";
      i += 2;
    } else if (star) {
      out += "*";
      i += star[0].length;
    } else if (alt) {
      // Only `\.`, `\/` and `\-` are literals; `\d`, `\w` and friends are classes this reader cannot turn into a glob.
      if (/\\[^./-]|\\$/.test(alt[1] as string)) return null;
      const alts = (alt[1] as string).split("|").map((a) => a.replace(/\\(.)/g, "$1"));
      if (!alts.every((a) => LITERAL.test(a))) return null;
      out += alts.length === 1 ? (alts[0] as string) : `{${alts.join(",")}}`;
      i += alt[0].length;
    } else if (rest.startsWith("\\") && /[./-]/.test(rest.charAt(1))) {
      out += rest.charAt(1);
      i += 2;
    } else if (/[A-Za-z0-9_@\-/]/.test(rest.charAt(0))) {
      out += rest.charAt(0);
      i++;
    } else return null;
  }
  if (out === "" || out === "**") return null;
  if (!anchored && !out.startsWith("**")) out = `**/${out}`;
  const hasExt = /\.[A-Za-z0-9]+$/.test(out);
  if (out.endsWith("/")) return `${out}**`;
  if (out.endsWith("**")) return out;
  return exact && hasExt ? out : `${out}/**`;
}

/** How many globs `expandBraces` would give: the product of the alternatives of every brace group. */
function expansionSize(glob: string): number {
  let n = 1;
  for (const m of glob.matchAll(/\{([^{}]*)\}/g)) {
    n *= (m[1] as string).split(",").length;
    if (n > MAX_EXPANSION) return n;
  }
  return n;
}

/** `a/{x,y}/**` as `a/x/**` and `a/y/**` (one brace group at a time, so several expand too). */
function expandBraces(glob: string): string[] {
  const m = /\{([^{}]*)\}/.exec(glob);
  if (!m) return [glob];
  return (m[1] as string)
    .split(",")
    .flatMap((alt) => expandBraces(glob.slice(0, m.index) + alt + glob.slice(m.index + m[0].length)));
}

const asList = (v: unknown): string[] =>
  typeof v === "string" ? [v] : Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];

function importFile(file: string, root: string): ImportResult {
  const warnings: string[] = [];
  const { tree, unreadable } = readConfigTree(root, file);
  if (unreadable || !isObject(tree)) {
    return { groups: [], warnings: [`${file}: needs manual import (not a literal config object)`] };
  }
  const forbidden = Array.isArray(tree.forbidden) ? tree.forbidden : [];
  if (Array.isArray(tree.allowed) && tree.allowed.length > 0) {
    warnings.push(`${file}: "allowed" rules are not imported`);
  }
  let cycles = false;
  const groups = new Map<string, DraftGroup>();
  const forbids = new Map<string, Set<string>>();
  let tooBig = false;
  /** The globs of one path regex, or null (warned) when it cannot be one or would expand past the cap. */
  const draft = (re: string, rule: string): { re: string; parts: string[] }[] | null => {
    const glob = regexToGlob(re);
    if (glob === null) {
      warnings.push(`${file}: rule ${rule}: cannot turn path ${show(re)} into a glob, skipped`);
      return null;
    }
    if (expansionSize(glob) > MAX_EXPANSION) {
      warnings.push(
        `${file}: rule ${rule}: path ${show(re)} expands to over ${MAX_EXPANSION} globs, skipped`,
      );
      tooBig = true;
      return null;
    }
    return [{ re, parts: expandBraces(glob) }];
  };
  const register = (items: { re: string; parts: string[] }[]): string[] =>
    items.flatMap(({ re, parts }) => {
      for (const g of parts)
        if (!groups.has(g))
          groups.set(g, { key: g, name: parts.length > 1 ? g : re, globs: [g], mayUse: null });
      return parts;
    });

  for (const r of forbidden) {
    if (!isObject(r)) continue;
    const rule = show(typeof r.name === "string" ? r.name : "(unnamed)");
    if (r.severity === "ignore") continue;
    const from = isObject(r.from) ? r.from : {};
    const to = isObject(r.to) ? r.to : {};
    if (to.circular === true) {
      cycles = true;
      continue;
    }
    const fromPaths = asList(from.path);
    const toPaths = asList(to.path);
    if (fromPaths.length === 0 || toPaths.length === 0) {
      const why = from.orphan === true ? "orphans" : "no from.path and to.path pair";
      warnings.push(`${file}: rule ${rule} not imported (${why})`);
      continue;
    }
    if (from.pathNot !== undefined || to.pathNot !== undefined) {
      warnings.push(`${file}: rule ${rule}: pathNot is ignored`);
    }
    tooBig = false;
    const fromDrafts = fromPaths.map((f) => draft(f, rule));
    const toDrafts = toPaths.map((t) => draft(t, rule));
    const okFrom = fromDrafts.flatMap((d) => d ?? []);
    const okTo = toDrafts.flatMap((d) => d ?? []);
    const pairs =
      okFrom.reduce((n, d) => n + d.parts.length, 0) * okTo.reduce((n, d) => n + d.parts.length, 0);
    if (tooBig) continue;
    if (pairs > MAX_PAIRS) {
      warnings.push(`${file}: rule ${rule}: from x to is over ${MAX_PAIRS} pairs, skipped`);
      continue;
    }
    for (const fk of register(okFrom)) {
      for (const tk of register(okTo)) {
        const set = forbids.get(fk) ?? new Set<string>();
        set.add(tk);
        forbids.set(fk, set);
      }
    }
  }

  // A `forbidden` rule denies its targets and allows everything else, so a group added after the import is allowed.
  const drafts = [...groups.keys()].map(
    (k): DraftGroup => ({ ...(groups.get(k) as DraftGroup), ...denyOnly(k, forbids) }),
  );
  return {
    groups: buildGroups("dependency-cruiser", drafts, warnings),
    warnings,
    ...(cycles ? { checks: { cycles: "warn" as const } } : {}),
  };
}

/** dependency-cruiser: `forbidden` rules with `from.path` and `to.path` become groups; a group's forbidden targets are its `mayNotUse` (deny-only). */
export const depCruiser: RuleImporter = {
  id: "dependency-cruiser",
  // By name: a config that is not a literal (`module.exports = require("x")()`) must still be found, to warn.
  detect: (root) => detectFiles(root, FILES, /^/),
  import: importFile,
};
