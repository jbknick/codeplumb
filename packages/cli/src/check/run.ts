import fs from "node:fs";
import path from "node:path";
import {
  baseReader,
  catchKey,
  cleanUntrustedText,
  ensureDataDir,
  fileId,
  hashSymbol,
  heal,
  isIndexable,
  loadConfig,
  loadRules,
  newCyclePaths,
  openStore,
  parseFile,
  refreshWorking,
  resetStaleStore,
  resolveExplicitBase,
  resolvePaths,
} from "@codeplumb/core";
import { catchInput } from "../hooks/catchLog.js";
import { type Finding, formatFinding } from "../hooks/findings.js";
import { checkContext, checkFile } from "../hooks/postToolUse.js";
import { git } from "../hooks/staged.js";
import { suppressionFindings } from "../hooks/suppressions.js";
import { type CheckItem, toSarif } from "./sarif.js";

export interface CheckOptions {
  /** Branch, tag or commit to compare with. Default: the turn-end check's base (`check.base`, else main/master). */
  base?: string;
  /** Check exactly these files (paths relative to `cwd`) instead of the files that differ from the base. */
  files?: string[];
}

export interface CheckReport {
  /** The base commit the files were compared with. */
  base: string;
  /** The files that were checked, repo-relative, in path order. */
  files: string[];
  findings: CheckItem[];
}

/** A usage error (bad `--base`, a file outside the repo): `codeplumb check` exits 2. */
export class CheckUsageError extends Error {}

const CHECK_OF: Record<string, string> = { import: "undeclared-import" };
const MAX_MESSAGE = 600;

const lineOf = (f: Finding): number => {
  const n = f.kind === "crossing" ? f.srcLine : f.kind === "cycle" ? 0 : f.line;
  return Math.max(1, n);
};

/** Maps a turn-end finding to a report item; the key is the catch-log key of the finding (#234). */
export function toItem(f: Finding): CheckItem {
  const c = catchInput(f);
  const check = CHECK_OF[c.check] ?? c.check;
  return {
    rule: `codeplumb/${check}`,
    check,
    path: c.path,
    line: lineOf(f),
    message: cleanUntrustedText(formatFinding(f), MAX_MESSAGE),
    key: catchKey(c.check, c.path, c.identity),
  };
}

function listChanged(root: string, base: string): string[] {
  const names = (args: string[]): string[] => {
    const r = git(root, args);
    return r.ok
      ? r.out
          .toString("utf8")
          .split("\0")
          .filter((p) => p !== "")
      : [];
  };
  return [
    ...new Set([
      ...names(["diff", "--name-only", "-z", "--diff-filter=ACMRD", base]),
      ...names(["ls-files", "--others", "--exclude-standard", "-z"]),
    ]),
  ].sort();
}

/** Repo-relative form of a `--files` entry (relative to `cwd`); a CheckUsageError when it is outside the repo. */
function relativeTo(root: string, cwd: string, p: string): string {
  const rel = path.relative(root, path.resolve(cwd, p));
  const parts = rel.split(path.sep);
  if (rel === "" || parts[0] === ".." || path.isAbsolute(rel))
    throw new CheckUsageError(`${p} is not inside the repository`);
  return parts.join("/");
}

/**
 * `codeplumb check` (spec section 14): the turn-end checks over the files that differ from the base. The files are
 * indexed into the working layer (the same refresh every query command does), each is checked with `checkFile`
 * against the functions and imports the base had, then new import cycles are looked up. Read-only apart from that
 * index refresh; it does not write the catch log (it is not a hook turn).
 */
export async function runCheck(cwd: string, opts: CheckOptions = {}): Promise<CheckReport> {
  const paths = resolvePaths(cwd);
  const root = paths.root;
  let explicit: string | undefined;
  if (opts.base !== undefined) {
    explicit = resolveExplicitBase(root, opts.base);
    if (explicit === undefined) throw new CheckUsageError(`unknown base ref: ${opts.base}`);
  }
  const base = baseReader(root, explicit ?? loadConfig(paths).check?.base);
  if (base.ref === undefined)
    throw new CheckUsageError("no base to compare with: the repository has no commit");
  const baseRef = base.ref;

  resetStaleStore(paths);
  ensureDataDir(paths);
  await heal(paths);
  await refreshWorking(paths);
  const store = openStore(paths.dbPath, { overlayPath: paths.overlayPath, repo: paths.repo });
  try {
    const config = loadConfig(paths);
    const files =
      opts.files !== undefined
        ? [...new Set(opts.files.map((p) => relativeTo(root, cwd, p)))].sort()
        : listChanged(root, baseRef);
    const checks = loadRules(root).rules.checks;
    // The same suppression lookup the hook uses; it resolves the base itself, so give it this run's base.
    const supp = suppressionFindings(root, { ...config, check: { ...config.check, base: baseRef } });
    // The index is the tree as it is, not the base, so a crossing cannot be told from the main layer: every
    // crossing of a changed function or an imported file counts (as in the pull request check).
    const ctx = { ...checkContext(paths, store, config, checks, supp), allEdges: true };
    const found: Finding[] = [];
    const sources: string[] = [];
    for (const rel of files) {
      if (!fs.existsSync(path.join(root, rel))) {
        // Deleted: only the suppression check applies (a removed test file counts, spec section 14).
        found.push(...supp(rel));
        continue;
      }
      if (!isIndexable(rel, config)) {
        found.push(...supp(rel));
        continue;
      }
      const text = base.read(rel);
      const baseline: Record<string, string> = {};
      if (text !== undefined) {
        const pf = parseFile(store.repo(), rel, text);
        for (const s of pf.symbols) {
          const body = pf.bodies.get(s.id);
          if (body) baseline[s.id] = hashSymbol(text, body, rel).exactHash;
        }
      }
      const r = await checkFile(ctx, rel, baseline, { before: { text } });
      // Team groups are findings like any other here; there is no per-turn cap.
      found.push(...r.found, ...r.foundTeam);
      sources.push(rel);
    }
    if (checks.cycles !== "off" && sources.length > 0) {
      const repo = store.repo();
      for (const cycle of newCyclePaths(
        store,
        sources.map((p) => fileId(repo, p)),
      ))
        found.push({ kind: "cycle", files: cycle });
    }
    return { base: baseRef, files, findings: found.map(toItem) };
  } finally {
    store.close();
  }
}

export function formatText(r: CheckReport): string {
  if (r.findings.length === 0) return `CodePlumb check: no findings in ${r.files.length} file(s).\n`;
  const lines = r.findings.map(
    (f) => `${cleanUntrustedText(f.path, MAX_MESSAGE)}:${f.line}: [${f.check}] ${f.message}`,
  );
  return `CodePlumb check: ${r.findings.length} finding(s) in ${r.files.length} file(s).\n${lines.join("\n")}\n`;
}

export function formatJson(r: CheckReport): string {
  return `${JSON.stringify({ base: r.base, files: r.files, findings: r.findings }, null, 2)}\n`;
}

export function formatSarif(r: CheckReport, version: string): string {
  return `${JSON.stringify(toSarif(r.findings, version), null, 2)}\n`;
}
