import {
  CHECK_NAMES,
  type CodePlumbConfig,
  catchKey,
  type DiscoverySkip,
  effectiveMode,
  fileId,
  globRefusal,
  IGNORE_FILE,
  isIndexable,
  matchAny,
  matchesAny,
  parseIgnores,
  type Rules,
  rulesBoundaryGroups,
  type Store,
  skipReasonOfFile,
  skipReasonsOfText,
  workspaceForPath,
} from "@codeplumb/core";
import type { CheckItem } from "./sarif.js";

/** Why the gate did not analyze a changed source file: a new ignore glob, or what discovery skips it for. */
export type UncheckedReason = "ignored" | DiscoverySkip;

const WHY: Record<UncheckedReason, string> = {
  ignored: `ignored by a glob this change adds to ${IGNORE_FILE}`,
  "generated-header": "its first lines mark it as generated",
  minified: "it reads as minified",
  "too-large": "larger than 1 MB",
};

/** The ignore globs of the policy commit's copy of ignore.json; none when it is missing or invalid. */
export function policyIgnoreGlobs(text: string | undefined): { globs: string[]; error?: string } {
  if (text === undefined) return { globs: [] };
  const { ignores, errors } = parseIgnores(text);
  const globs = ignores.entries.map((e) => e.glob).filter((g) => globRefusal(g) === null);
  return { globs, ...(errors[0] === undefined ? {} : { error: errors[0] }) };
}

/**
 * Why a changed file that the policy commit's rules keep is not analyzed, or undefined. `config` is the working tree's
 * (the one the index was refreshed with). `before` is the file at the base, with the path it had there: a file the base
 * already skipped for the same reason is existing state.
 */
export function uncheckedReason(
  root: string,
  rel: string,
  config: CodePlumbConfig,
  before: () => { path: string; text: string | undefined },
): UncheckedReason | undefined {
  if (config.ignored !== undefined && matchesAny(config.ignored, rel)) return "ignored";
  const reason = skipReasonOfFile(root, rel);
  if (reason === undefined) return undefined;
  const base = before();
  // A base copy at an excluded path (a renamed file) was never analyzed by path, so its content says nothing.
  const { ignored: _ignored, ...bare } = config;
  if (base.text === undefined || !isIndexable(base.path, bare)) return reason;
  return skipReasonsOfText(base.path, base.text).includes(reason) ? undefined : reason;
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

/** The `unchecked` finding of one file. */
export function uncheckedItem(rules: Rules, store: Store, rel: string, reason: UncheckedReason): CheckItem {
  return {
    rule: "codeplumb/unchecked",
    check: "unchecked",
    path: rel,
    line: 1,
    message: `not checked: ${WHY[reason]}. The gate did not analyze this file. If that is intended, add its path to ${IGNORE_FILE} on the base branch.`,
    key: catchKey("unchecked", rel, reason),
    ...uncheckedMode(rules, store, rel),
    status: "new",
  };
}
