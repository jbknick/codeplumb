import fs from "node:fs";
import path from "node:path";
import {
  CHECK_NAMES,
  type CodePlumbConfig,
  catchKey,
  cleanUntrustedText,
  type DiscoverySkip,
  effectiveMode,
  fileId,
  globRefusal,
  IGNORE_FILE,
  isIndexable,
  isMinifiedName,
  languageOfPath,
  listRepoFiles,
  matchAny,
  matchesAny,
  parseIgnores,
  type Rules,
  rulesBoundaryGroups,
  type Store,
  skippedByName,
  skipReasonOfFile,
  skipReasonsOfText,
  symlinkOf,
  workspaceForPath,
} from "@codeplumb/core";
import type { CheckItem } from "./sarif.js";

/** Why the gate did not analyze a changed source file: what discovery skips it for. */
export type UncheckedReason = DiscoverySkip | "minified-name";

const WHY: Record<UncheckedReason, string> = {
  symlink: "it is a symbolic link",
  "generated-header": "its first lines mark it as generated",
  minified: "it reads as minified",
  "minified-name": "its name marks it as minified",
  "too-large": "larger than 1 MB",
};

/** How many of a glob's files decide the mode of its finding. */
const GLOB_MODE_FILES = 500;
/** How many entries of a linked directory are looked at for a source file. */
const LINK_ENTRIES = 2000;

/** The ignore globs of the policy commit's copy of ignore.json; none when it is missing or invalid. */
export function policyIgnoreGlobs(text: string | undefined): { globs: string[]; error?: string } {
  if (text === undefined) return { globs: [] };
  const { ignores, errors } = parseIgnores(text);
  const globs = ignores.entries.map((e) => e.glob).filter((g) => globRefusal(g) === null);
  return { globs, ...(errors[0] === undefined ? {} : { error: errors[0] }) };
}

export interface Unchecked {
  reason: UncheckedReason;
  why: string;
  /** The path whose rules decide the mode, when it is not the finding's own. */
  modeAt?: string;
}

/** The file at the base, as the run sees it. */
export interface BaseSide {
  /** The path the file had at the base: the old one when it was renamed. */
  path: string;
  /** Its text there; undefined when the base does not have it. */
  text: () => string | undefined;
  /** True when the base tree has a symbolic link at this path. */
  isLink: (rel: string) => boolean;
}

/** A source file under the directory, looking at no more than `LINK_ENTRIES` entries and following no link. */
function sourceUnder(dir: string): string | undefined {
  const queue = [dir];
  let seen = 0;
  for (let at = queue.pop(); at !== undefined; at = queue.pop()) {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(at, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      if (++seen > LINK_ENTRIES) return undefined;
      if (e.isDirectory() && e.name !== "node_modules") queue.push(path.join(at, e.name));
      else if (e.isFile() && languageOfPath(e.name) !== undefined) return path.join(at, e.name);
    }
  }
  return undefined;
}

/**
 * For a changed path that is itself a link to a directory, a source file as it would be named under the link, or
 * undefined: the link's own path has no language, so that file decides the mode.
 */
function linkedSource(root: string, rel: string, policyConfig: CodePlumbConfig): string | undefined {
  const abs = path.join(root, rel);
  try {
    if (!fs.lstatSync(abs).isSymbolicLink() || !fs.statSync(abs).isDirectory()) return undefined;
  } catch {
    return undefined;
  }
  // `readdirSync` follows the link it is given, so the walk starts in the target.
  const found = sourceUnder(abs);
  if (found === undefined) return undefined;
  const under = `${rel}/${path.relative(abs, found).split(path.sep).join("/")}`;
  return isIndexable(under, policyConfig) ? under : undefined;
}

/**
 * Why a changed path that exists is not analyzed, or undefined. `config` is the working tree's (the one the index was
 * refreshed with) and `policyConfig` the same with the policy commit's ignore globs. What the base already had is
 * existing state and gives nothing. A file hidden by an added glob is left to the glob's finding (`addedGlobItems`).
 */
export function uncheckedReason(
  root: string,
  rel: string,
  config: CodePlumbConfig,
  policyConfig: CodePlumbConfig,
  base: BaseSide,
): Unchecked | undefined {
  const as = (reason: UncheckedReason, why: string = WHY[reason]): Unchecked => ({ reason, why });
  if (skippedByName(rel, policyConfig)) {
    const wasNamed = base.path === rel ? base.text() !== undefined : isMinifiedName(base.path);
    return wasNamed ? undefined : as("minified-name");
  }
  if (!isIndexable(rel, policyConfig)) {
    const under = linkedSource(root, rel, policyConfig);
    return under === undefined || base.isLink(rel) ? undefined : { ...as("symlink"), modeAt: under };
  }
  if (config.ignored !== undefined && matchesAny(config.ignored, rel)) return undefined;
  const reason = skipReasonOfFile(root, rel);
  if (reason === undefined) return undefined;
  if (reason === "symlink") {
    const link = symlinkOf(root, rel) ?? rel;
    if (base.isLink(link)) return undefined;
    return as(reason, link === rel ? WHY.symlink : "it is under a symbolic link");
  }
  const text = base.text();
  // A base copy at an excluded path (a renamed file) was never analyzed by path, so its content says nothing.
  const { ignored: _ignored, ...bare } = config;
  if (text === undefined || !isIndexable(base.path, bare)) return as(reason);
  return skipReasonsOfText(base.path, text).includes(reason) ? undefined : as(reason);
}

/** `block` when the policy's rules block any of the four checks for this path (a file not analyzed could break it). */
function uncheckedMode(rules: Rules, store: Store, rel: string): { mode: "warn" | "block"; note?: string } {
  const workspaces = store.listWorkspaces();
  const node = {
    id: fileId(store.repo(), rel),
    kind: "file",
    path: rel,
    ...(workspaces.length > 0 ? { workspace: workspaceForPath(workspaces, rel).id } : {}),
  };
  // `checks.crossings: off` drops every rules.json crossing, a group's own mode included.
  const groups =
    rules.checks.crossings === "off"
      ? []
      : rulesBoundaryGroups(rules).filter((g) => matchAny(g.selectors, node));
  const modes = [
    ...CHECK_NAMES.map((check) => effectiveMode(rules, check, { path: rel })),
    ...groups.map((g) => effectiveMode(rules, "crossings", { path: rel, groupId: g.id })),
  ];
  if (modes.some((m) => m.mode === "block")) return { mode: "block" };
  const note = modes.find((m) => m.note !== undefined)?.note;
  return { mode: "warn", ...(note === undefined ? {} : { note }) };
}

const item = (
  file: string,
  identity: string,
  why: string,
  mode: { mode: "warn" | "block"; note?: string },
): CheckItem => ({
  rule: "codeplumb/unchecked",
  check: "unchecked",
  path: file,
  line: 1,
  message: `not checked: ${why}. The gate did not analyze this file. If that is intended, add its path to ${IGNORE_FILE} on the base branch.`,
  key: catchKey("unchecked", file, identity),
  ...mode,
  status: "new",
});

/** The `unchecked` finding of one file. */
export function uncheckedItem(rules: Rules, store: Store, rel: string, found: Unchecked): CheckItem {
  return item(rel, found.reason, found.why, uncheckedMode(rules, store, found.modeAt ?? rel));
}

/**
 * One finding for each glob of the working tree's ignore list that the policy commit's does not have and that hides a
 * file the gate would otherwise analyze, changed or not: the index leaves it out, and with it what it takes part in.
 */
export function addedGlobItems(
  root: string,
  rules: Rules,
  store: Store,
  config: CodePlumbConfig,
  policyConfig: CodePlumbConfig,
  policyRef: string,
): CheckItem[] {
  const listed = new Set(policyConfig.ignored);
  const added = [...new Set(config.ignored)].filter((g) => !listed.has(g)).sort();
  if (added.length === 0) return [];
  const files = listRepoFiles(root)
    .filter((p) => isIndexable(p, policyConfig) && fs.existsSync(path.join(root, p)))
    .sort();
  const out: CheckItem[] = [];
  for (const glob of added) {
    const hidden = files.filter((p) => matchesAny([glob], p));
    if (hidden.length === 0) continue;
    let mode: { mode: "warn" | "block"; note?: string } = { mode: "warn" };
    for (const p of hidden.slice(0, GLOB_MODE_FILES)) {
      const m = uncheckedMode(rules, store, p);
      if (m.mode === "block" || mode.note === undefined) mode = m;
      if (mode.mode === "block") break;
    }
    const examples = hidden
      .slice(0, 3)
      .map((p) => cleanUntrustedText(p, 120))
      .join(", ");
    const why = `${hidden.length} file(s) ignored by the glob \`${cleanUntrustedText(glob, 120)}\`, which is not in the ignore list of ${policyRef} (for example ${examples})`;
    out.push(item(IGNORE_FILE, `ignored:${glob}`, why, mode));
  }
  return out;
}
