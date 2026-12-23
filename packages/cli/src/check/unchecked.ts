import fs from "node:fs";
import path from "node:path";
import {
  CHECK_NAMES,
  type CodePlumbConfig,
  catchKey,
  cleanUntrustedText,
  type DiscoverySkip,
  globRefusal,
  IGNORE_FILE,
  isIndexable,
  isMinifiedName,
  listRepoFiles,
  matchesAny,
  parseIgnores,
  type Rules,
  skippedByName,
  skipReasonOfFile,
  skipReasonsOfText,
  symlinkOf,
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
}

/** The file at the base, as the run sees it. */
export interface BaseSide {
  /** The path the file had at the base: the old one when it was renamed. */
  path: string;
  /** Its text there; undefined when the base does not have it, or it is too large to read (`tooLarge`). */
  text: () => string | undefined;
  /** True when the base has the file but it is over the size limit, so it was not read. */
  tooLarge: () => boolean;
  /** True when the base tree has a symbolic link at this path. */
  isLink: (rel: string) => boolean;
}

/**
 * True for a changed path that is itself a link to a directory holding a path-indexable file, as named under the link.
 * The walk follows no further link and stops at `LINK_ENTRIES` entries, where the directory counts as holding one.
 */
function linksSources(root: string, rel: string, policyConfig: CodePlumbConfig): boolean {
  const abs = path.join(root, rel);
  try {
    if (!fs.lstatSync(abs).isSymbolicLink() || !fs.statSync(abs).isDirectory()) return false;
  } catch {
    return false;
  }
  // `readdirSync` follows the link it is given, so the walk starts in the target.
  const queue = [abs];
  let seen = 0;
  for (let at = queue.pop(); at !== undefined; at = queue.pop()) {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(at, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      // A link at an excluded path stays out, however large its target.
      if (++seen > LINK_ENTRIES) return isIndexable(`${rel}/index.ts`, policyConfig);
      const full = path.join(at, e.name);
      if (e.isDirectory() && e.name !== "node_modules") queue.push(full);
      else if (e.isFile()) {
        const under = `${rel}/${path.relative(abs, full).split(path.sep).join("/")}`;
        if (isIndexable(under, policyConfig)) return true;
      }
    }
  }
  return false;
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
    const wasNamed =
      base.path === rel ? base.text() !== undefined || base.tooLarge() : isMinifiedName(base.path);
    return wasNamed ? undefined : as("minified-name");
  }
  if (!isIndexable(rel, policyConfig))
    return linksSources(root, rel, policyConfig) && !base.isLink(rel) ? as("symlink") : undefined;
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
  // A base copy over the size limit is not read; it was left out for its size, as this one is.
  if (reason === "too-large" && base.tooLarge() && isIndexable(base.path, bare)) return undefined;
  if (text === undefined || !isIndexable(base.path, bare)) return as(reason);
  return skipReasonsOfText(base.path, text).includes(reason) ? undefined : as(reason);
}

/**
 * The mode of every `unchecked` finding of a run: `block` when the policy can block anything at all, since a file the
 * gate did not analyze can be either end of what a check would report. The precision bar is per language of a finding
 * and is not applied: that a file was not analyzed is certain. `requiredTeam` says a team boundary crossing blocks.
 */
export function uncheckedMode(rules: Rules, requiredTeam = false): "warn" | "block" {
  // `checks.crossings: off` drops every rules.json crossing, a group's own mode included.
  const groupBlocks = rules.checks.crossings !== "off" && rules.groups.some((g) => g.mode === "block");
  return requiredTeam || groupBlocks || CHECK_NAMES.some((check) => rules.checks[check] === "block")
    ? "block"
    : "warn";
}

const item = (file: string, identity: string, why: string, mode: "warn" | "block"): CheckItem => ({
  rule: "codeplumb/unchecked",
  check: "unchecked",
  path: file,
  line: 1,
  message: `not checked: ${why}. The gate did not analyze this file. If that is intended, add its path to ${IGNORE_FILE} on the base branch.`,
  key: catchKey("unchecked", file, identity),
  mode,
  status: "new",
});

/** The `unchecked` finding of one file. */
export function uncheckedItem(mode: "warn" | "block", rel: string, found: Unchecked): CheckItem {
  return item(rel, found.reason, found.why, mode);
}

/**
 * One finding for each glob of the working tree's ignore list that the policy commit's does not have and that hides a
 * file the gate would otherwise analyze, changed or not: the index leaves it out, and with it what it takes part in.
 */
export function addedGlobItems(
  root: string,
  mode: "warn" | "block",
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
    const examples = hidden
      .slice(0, 3)
      .map((p) => cleanUntrustedText(p, 120))
      .join(", ");
    const why = `${hidden.length} file(s) ignored by the glob \`${cleanUntrustedText(glob, 120)}\`, which is not in the ignore list of ${policyRef} (for example ${examples})`;
    out.push(item(IGNORE_FILE, `ignored:${glob}`, why, mode));
  }
  return out;
}
