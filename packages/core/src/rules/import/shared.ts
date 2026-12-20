import fs from "node:fs";
import path from "node:path";
import { cleanUntrustedText } from "../../text/untrusted.js";
import { readJsonc } from "../../workspace/index.js";
import { escapeGlob, groupSlug } from "../infer.js";
import type { RuleGroup } from "../schema.js";
import { exportedLiteral } from "./jsliteral.js";

/** Schema limits (`../schema.ts`): groups per file, selectors / `mayUse` per group, glob length. */
export const MAX_GROUPS = 200;
export const MAX_LIST = 50;
export const MAX_GLOB = 300;
const MAX_CONFIG_BYTES = 1_000_000;
const MAX_WALK_DEPTH = 20;

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/** A group as an importer sees it: `key` names it inside the config, `mayUse` lists other drafts by key. */
export interface DraftGroup {
  key: string;
  /** The tool's own text for the group; it is untrusted and is cleaned into the group name. */
  name: string;
  globs: string[];
  /** Keys of the groups it may use; `null` for no rule. */
  mayUse: string[] | null;
  /** `any` (with `mayNotUse`): the group's `mayUse` asks for one of its entries, not all (see `RuleGroup.mayUseMatch`). */
  mayUseMatch?: "any";
  /**
   * Keys no target may be in. With `mayUse: null` and `mayUseMatch: "any"` the group is deny-only: everything else
   * is allowed, the way a forbidden rule reads. Without `mayUseMatch: "any"` it is kept only with a `mayUse`.
   */
  mayNotUse?: string[];
}

/** Turns drafts into schema-valid groups: ids, cleaned names, deterministic order, limits enforced with warnings. */
export function buildGroups(tool: string, drafts: readonly DraftGroup[], warnings: string[]): RuleGroup[] {
  const sorted = [...drafts].sort((a, b) => cmp(a.key, b.key));
  const used = new Set<string>();
  const idOf = new Map<string, string>();
  const ids: string[] = [];
  for (const d of sorted) {
    if (idOf.has(d.key)) continue;
    const base = groupSlug(d.key);
    let id = base;
    for (let n = 2; used.has(id); n++) id = `${base.slice(0, 60)}-${n}`;
    used.add(id);
    idOf.set(d.key, id);
    ids.push(id);
  }
  const out: RuleGroup[] = [];
  for (const d of sorted) {
    const id = idOf.get(d.key) as string;
    if (out.some((g) => g.id === id)) continue;
    const globs = [...new Set(d.globs)].filter((g) => g.length > 0 && g.length <= MAX_GLOB);
    if (globs.length < d.globs.length)
      warnings.push(`${id}: dropped a glob that is empty or over ${MAX_GLOB} characters`);
    if (globs.length === 0) {
      warnings.push(`${id}: no usable path pattern, group not imported`);
      continue;
    }
    if (globs.length > MAX_LIST) warnings.push(`${id}: kept ${MAX_LIST} of ${globs.length} path patterns`);
    let mayUse: string[] | null = null;
    if (d.mayUse !== null) {
      const known = d.mayUse.map((k) => idOf.get(k)).filter((x): x is string => x !== undefined && x !== id);
      mayUse = [...new Set(known)].sort(cmp);
      if (mayUse.length > MAX_LIST) {
        warnings.push(`${id}: kept ${MAX_LIST} of ${mayUse.length} mayUse entries`);
        mayUse = mayUse.slice(0, MAX_LIST);
      }
    }
    let mayNotUse: string[] | undefined;
    const denyOnly = mayUse === null && d.mayUseMatch === "any";
    if (d.mayNotUse !== undefined && (mayUse !== null || denyOnly)) {
      const known = d.mayNotUse
        .map((k) => idOf.get(k))
        .filter((x): x is string => x !== undefined && x !== id);
      mayNotUse = [...new Set(known)].sort(cmp);
      if (mayNotUse.length > MAX_LIST) {
        warnings.push(`${id}: kept ${MAX_LIST} of ${mayNotUse.length} mayNotUse entries`);
        mayNotUse = mayNotUse.slice(0, MAX_LIST);
      }
    }
    out.push({
      id,
      name: cleanUntrustedText(d.name, 80) || id,
      selectors: globs.slice(0, MAX_LIST).map((glob) => ({ type: "glob" as const, glob })),
      mayUse,
      source: `imported:${tool}`,
      approved: true,
      ...(d.mayUseMatch !== undefined && (mayUse !== null || (mayNotUse?.length ?? 0) > 0)
        ? { mayUseMatch: d.mayUseMatch }
        : {}),
      ...(mayNotUse !== undefined && mayNotUse.length > 0 ? { mayNotUse } : {}),
    });
  }
  if (out.length > MAX_GROUPS) {
    warnings.push(`kept ${MAX_GROUPS} of ${out.length} groups`);
    out.length = MAX_GROUPS;
  }
  // A kept group's `mayUse` must not name a trimmed one.
  const kept = new Set(out.map((g) => g.id));
  return out
    .map((g): RuleGroup => {
      const { mayNotUse, mayUseMatch, ...rest } = g;
      const deny = mayNotUse?.filter((m) => kept.has(m));
      const base = g.mayUse === null ? rest : { ...rest, mayUse: g.mayUse.filter((m) => kept.has(m)) };
      // A deny-only group whose denies were all trimmed is no rule at all.
      const keepMatch = mayUseMatch !== undefined && (g.mayUse !== null || (deny?.length ?? 0) > 0);
      return {
        ...base,
        ...(keepMatch ? { mayUseMatch } : {}),
        ...(deny !== undefined && deny.length > 0 ? { mayNotUse: deny } : {}),
      };
    })
    .sort((a, b) => cmp(a.id, b.id));
}

/** Whether a repo-relative file exists as a regular file under `root` and is small enough to read. */
function readable(root: string, rel: string): string | null {
  const abs = path.join(root, rel);
  try {
    const st = fs.statSync(abs);
    return st.isFile() && st.size <= MAX_CONFIG_BYTES ? abs : null;
  } catch {
    return null;
  }
}

/** The existing files among `names` (repo-relative, at the root) whose text contains `needle`, in `names` order. */
export function detectFiles(root: string, names: readonly string[], needle: RegExp): string[] {
  const out: string[] = [];
  for (const n of names) {
    const abs = readable(root, n);
    if (abs === null) continue;
    try {
      if (needle.test(fs.readFileSync(abs, "utf8"))) out.push(n);
    } catch {
      // unreadable: not detected
    }
  }
  return out;
}

export interface ConfigTree {
  tree?: unknown;
  /** Set when the file is JS and its export is not a literal this scanner can read. */
  unreadable?: boolean;
  /** Why a JS file could not be read, when the reader gave up on it (malformed or runaway input). */
  warning?: string;
}

/**
 * Reads a config file without running it: JSON and JSONC with `readJsonc` (`package.json` gives `eslintConfig`,
 * or `nx` when `key` says so), JS files with `exportedLiteral`.
 */
export function readConfigTree(root: string, rel: string, key?: string): ConfigTree {
  const abs = readable(root, rel);
  if (abs === null) return { unreadable: true };
  if (/\.(?:[cm]?js|[cm]?ts)$/.test(rel)) {
    let text: string;
    try {
      text = fs.readFileSync(abs, "utf8");
    } catch {
      return { unreadable: true };
    }
    let warning: string | undefined;
    const tree = exportedLiteral(text, (w) => {
      warning = w;
    });
    if (tree !== undefined) return { tree };
    return warning === undefined ? { unreadable: true } : { unreadable: true, warning };
  }
  const json = readJsonc(abs);
  if (json === null) return { unreadable: true };
  if (path.basename(rel) === "package.json") {
    const v = key === undefined ? undefined : json[key];
    return v === undefined ? { unreadable: true } : { tree: v };
  }
  return { tree: json };
}

/** Every `[key, value]` pair of a parsed config whose key satisfies `want`, in document order. */
export function findEntries(tree: unknown, want: (key: string) => boolean): [string, unknown][] {
  const out: [string, unknown][] = [];
  const visit = (v: unknown, depth: number): void => {
    if (depth > MAX_WALK_DEPTH || v === null || typeof v !== "object") return;
    if (Array.isArray(v)) {
      for (const x of v) visit(x, depth + 1);
      return;
    }
    for (const [k, x] of Object.entries(v)) {
      if (want(k)) out.push([k, x]);
      visit(x, depth + 1);
    }
  };
  visit(tree, 0);
  return out;
}

export const isObject = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v);

/** `"a"`, `["a", "b"]` or `[["a", {opts}], {type: "b"}]` as a list of strings. */
export function stringList(v: unknown): string[] {
  const one = (x: unknown): string[] => {
    if (typeof x === "string") return [x];
    if (isObject(x) && typeof x.type === "string") return [x.type];
    if (Array.isArray(x) && typeof x[0] === "string") return [x[0]];
    return [];
  };
  return Array.isArray(v) ? v.flatMap(one) : one(v);
}

/** Plain text for a warning: untrusted names cleaned and shortened. */
export const show = (s: string): string => cleanUntrustedText(s, 60);

/** At most this many forbidden (source, target) pairs per contract or rule; past it the contract is skipped with a warning. */
export const MAX_PAIRS = 5000;
/** At most this many group keys (modules, layers, components) one config may name. */
export const MAX_KEYS = 1000;

/** `escapeGlob` for text where `*` is a wildcard the tool meant: every other metacharacter (and `\`) is escaped. */
export function escapeKeepStars(s: string): string {
  return s.split("*").map(escapeGlob).join("*");
}

/** Adds `target` to what `source` may not use (never itself). */
export function forbidTarget(forbid: Map<string, Set<string>>, source: string, target: string): void {
  if (source === target) return;
  let set = forbid.get(source);
  if (set === undefined) {
    set = new Set();
    forbid.set(source, set);
  }
  set.add(target);
}

/**
 * A deny-only draft for a key: `mayUse: null`, `mayUseMatch: "any"` and what the tool forbids it as `mayNotUse`, so a
 * group the config never named (an approved inferred group, a hand-written one) stays allowed, as in the tool.
 * `null` mayUse and no deny when no rule names the key.
 */
export function denyOnly(
  key: string,
  forbid: ReadonlyMap<string, ReadonlySet<string>>,
): Pick<DraftGroup, "mayUse" | "mayUseMatch" | "mayNotUse"> {
  const f = forbid.get(key);
  return f === undefined || f.size === 0
    ? { mayUse: null }
    : { mayUse: null, mayUseMatch: "any", mayNotUse: [...f].sort(cmp) };
}

/** `mayUse` for a key: every other key of the config minus what it may not use; `null` when no rule names it. */
export function allowedAfterForbid(
  key: string,
  universe: readonly string[],
  forbid: ReadonlyMap<string, ReadonlySet<string>>,
): string[] | null {
  const f = forbid.get(key);
  return f === undefined ? null : universe.filter((k) => k !== key && !f.has(k));
}
