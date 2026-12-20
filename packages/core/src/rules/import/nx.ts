import fs from "node:fs";
import path from "node:path";
import { readJsonc } from "../../workspace/index.js";
import { escapeGlob } from "../infer.js";
import {
  buildGroups,
  type DraftGroup,
  detectFiles,
  findEntries,
  isObject,
  readConfigTree,
  show,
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
  "nx.json",
];
const RULE = /enforce-module-boundaries/;
const SKIP_DIRS = new Set(["node_modules", "dist", "build", "out", "coverage", "tmp"]);
const MAX_DEPTH = 8;
const MAX_DIRS = 20_000;

/** Repo-relative dirs of the Nx projects (a `project.json`) and the tags each declares, in path order. */
function projectTags(root: string): { dir: string; tags: string[] }[] {
  const out: { dir: string; tags: string[] }[] = [];
  let seen = 0;
  const walk = (rel: string, depth: number): void => {
    if (seen++ > MAX_DIRS) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(path.join(root, rel), { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    if (entries.some((e) => e.isFile() && e.name === "project.json")) {
      const tags = readJsonc(path.join(root, rel, "project.json"))?.tags;
      out.push({
        dir: rel === "" ? "." : rel,
        tags: Array.isArray(tags) ? tags.filter((t): t is string => typeof t === "string") : [],
      });
    }
    if (depth >= MAX_DEPTH) return;
    for (const e of entries) {
      if (e.isDirectory() && !e.name.startsWith(".") && !SKIP_DIRS.has(e.name)) {
        walk(rel === "" ? e.name : `${rel}/${e.name}`, depth + 1);
      }
    }
  };
  walk("", 0);
  return out;
}

/** `scope:*` style tag patterns: `*` matches any run of characters. */
function tagMatcher(pattern: string): (tag: string) => boolean {
  if (!pattern.includes("*")) return (t) => t === pattern;
  // No regex (a pattern with many `*` would be a ReDoS): prefix, suffix, then the middle pieces in order. Linear.
  const pieces = pattern.split("*");
  const prefix = pieces[0] as string;
  const suffix = pieces[pieces.length - 1] as string;
  const middle = pieces.slice(1, -1).filter((p) => p !== "");
  return (t) => {
    if (t.length < prefix.length + suffix.length || !t.startsWith(prefix) || !t.endsWith(suffix))
      return false;
    const end = t.length - suffix.length;
    let at = prefix.length;
    for (const m of middle) {
      const i = t.indexOf(m, at);
      if (i < 0 || i + m.length > end) return false;
      at = i + m.length;
    }
    return true;
  };
}

const strings = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];

function importFile(file: string, root: string): ImportResult {
  const warnings: string[] = [];
  const { tree, unreadable, warning } = readConfigTree(root, file);
  if (unreadable || tree === undefined) {
    return {
      groups: [],
      warnings: [`${file}: needs manual import`, ...(warning === undefined ? [] : [`${file}: ${warning}`])],
    };
  }
  const settings = findEntries(tree, (k) => RULE.test(k));
  let constraints: Record<string, unknown>[] = [];
  for (const [, s] of settings) {
    const opts = Array.isArray(s) && s[0] !== "off" && s[0] !== 0 ? s[1] : undefined;
    if (isObject(opts) && Array.isArray(opts.depConstraints)) {
      for (const c of opts.depConstraints) if (isObject(c)) constraints.push(c);
    }
  }
  if (constraints.length === 0) {
    return { groups: [], warnings: [`${file}: no depConstraints found, needs manual import`] };
  }
  // `allSourceTags` with several tags applies to a project that has all of them; a group is one tag, so it cannot say that.
  const multi = constraints.filter((c) => strings(c.allSourceTags).length > 1);
  if (multi.length > 0) {
    warnings.push(
      `${file}: ${multi.length} constraint(s) with several allSourceTags are not imported (a group is one tag), needs manual import`,
    );
    constraints = constraints.filter((c) => !multi.includes(c));
  }

  const projects = projectTags(root);
  const tagDirs = new Map<string, string[]>();
  for (const p of projects) for (const t of p.tags) tagDirs.set(t, [...(tagDirs.get(t) ?? []), p.dir]);
  const allTags = [...tagDirs.keys()].sort();
  const expand = (patterns: string[]): Set<string> => {
    const out = new Set<string>();
    for (const pat of patterns) for (const t of allTags.filter(tagMatcher(pat))) out.add(t);
    return out;
  };

  const tags = new Set<string>();
  for (const c of constraints) {
    for (const t of [
      ...strings(c.allSourceTags),
      ...(typeof c.sourceTag === "string" ? [c.sourceTag] : []),
    ]) {
      if (!t.includes("*")) tags.add(t);
    }
    for (const t of strings(c.onlyDependOnLibsWithTags)) if (!t.includes("*")) tags.add(t);
  }
  const groupTags = [...tags].filter((t) => {
    if (tagDirs.has(t)) return true;
    warnings.push(`${file}: tag ${show(t)} has no project, skipped`);
    return false;
  });

  // Nx checks a project against every constraint its tags match (all of them must pass), and a constraint passes a
  // target that has at least one tag of `onlyDependOnLibsWithTags` and none of `notDependOnLibsWithTags`. So a group
  // is `mayUseMatch: "any"`, `mayUse` holds the tags a constraint accepts and `mayNotUse` the denied ones.
  const drafts: DraftGroup[] = groupTags.map((t) => {
    let allowed = null as Set<string> | null;
    let matched = false;
    const denied = new Set<string>();
    for (const c of constraints) {
      const sources = [
        ...strings(c.allSourceTags),
        ...(typeof c.sourceTag === "string" ? [c.sourceTag] : []),
      ];
      if (!sources.some((s) => tagMatcher(s)(t))) continue;
      matched = true;
      for (const x of expand(strings(c.notDependOnLibsWithTags))) denied.add(x);
      // A constraint with no `onlyDependOnLibsWithTags` asks for no tag. Several lists add up: a group holds one list, so
      // a target passes on any of them (looser than Nx, which wants one tag from each).
      if (Array.isArray(c.onlyDependOnLibsWithTags)) {
        const only = expand(strings(c.onlyDependOnLibsWithTags));
        // A list that expands to every tag (`*`) constrains nothing.
        if (only.size >= allTags.length) continue;
        allowed = allowed === null ? only : new Set([...allowed, ...only]);
      }
    }
    if (matched && allowed === null) allowed = new Set(allTags);
    return {
      key: t,
      name: t,
      globs: (tagDirs.get(t) as string[]).map((d) => (d === "." ? "**" : `${escapeGlob(d)}/**`)),
      mayUse: allowed === null ? null : [...allowed].filter((x) => x !== t && !denied.has(x)),
      ...(allowed === null
        ? {}
        : { mayUseMatch: "any" as const, mayNotUse: [...denied].filter((x) => x !== t) }),
    };
  });
  return { groups: buildGroups("nx", drafts, warnings), warnings };
}

/** Nx: `@nx/enforce-module-boundaries` `depConstraints` over project tags; a tag's group is the projects carrying it. */
export const nx: RuleImporter = {
  id: "nx",
  detect: (root) => detectFiles(root, FILES, RULE),
  import: importFile,
};
