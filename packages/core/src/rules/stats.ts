import fs from "node:fs";
import path from "node:path";
import type { CatchEntry } from "../catchlog/log.js";
import { type CodePlumbConfig, loadConfig } from "../config/index.js";
import { isIndexable, listRepoFiles } from "../discover/index.js";
import { resolvePaths } from "../paths/index.js";
import { BACKTEST_MAX_FILE_BYTES } from "./backtest.js";
import { ForbidRunner, type ForbidUses, forbidUses, ruleAppliesTo } from "./forbid.js";
import type { ForbidRule } from "./schema.js";

export interface RuleStats {
  rule: string;
  /** `caught` events. */
  fired: number;
  /** `fixed` events. */
  fixed: number;
  /** Caught keys whose last event is `stale`, or that were never fixed: left in place. */
  overridden: number;
  /** `disputed` events. */
  disputed: number;
}

/**
 * Per rule id, from the catch log: how often it fired, was fixed, was left in place and was disputed. Rules in `ids`
 * with no events are listed with zeros; a rule id only the log knows (a removed rule) is listed too. Pure.
 */
export function ruleStats(entries: readonly CatchEntry[], ids: readonly string[] = []): RuleStats[] {
  const by = new Map<string, RuleStats>();
  const get = (rule: string): RuleStats => {
    let s = by.get(rule);
    if (s === undefined) {
      s = { rule, fired: 0, fixed: 0, overridden: 0, disputed: 0 };
      by.set(rule, s);
    }
    return s;
  };
  for (const id of ids) get(id);
  // The last lifecycle event of each key of a session: fixed closes it, caught and stale leave it in place.
  const last = new Map<string, { rule: string; event: string }>();
  for (const e of entries) {
    if (e.rule === undefined) continue;
    const s = get(e.rule);
    if (e.event === "disputed") s.disputed++;
    else {
      if (e.event === "caught") s.fired++;
      else if (e.event === "fixed") s.fixed++;
      last.set(`${e.session}\0${e.key}`, { rule: e.rule, event: e.event });
    }
  }
  for (const { rule, event } of last.values()) if (event !== "fixed") get(rule).overridden++;
  return [...by.values()].sort((a, b) => (a.rule < b.rule ? -1 : a.rule > b.rule ? 1 : 0));
}

/** Regex time for the count of existing uses: per rule and file, and for the whole run. */
const USES_JOB_BUDGET_MS = 2000;
const USES_RUN_BUDGET_MS = 60_000;
const USES_STARTUP_MS = 10_000;

/**
 * The text of every file in the work tree that a forbid rule covers: the files git knows that are indexable and not
 * excluded by the configuration (`isIndexable`, as for the turn-end check), that at least one rule's `files` globs
 * match, that are regular files (no symlinks) and at most 1 MiB. Each file is read when the caller asks for it.
 */
function* coveredFiles(
  root: string,
  rules: readonly ForbidRule[],
  config: CodePlumbConfig,
): Generator<{ path: string; text: string }> {
  for (const rel of listRepoFiles(root)) {
    if (!isIndexable(rel, config) || !rules.some((r) => ruleAppliesTo(r, rel))) continue;
    const abs = path.join(root, rel);
    try {
      const st = fs.lstatSync(abs);
      if (!st.isFile() || st.size > BACKTEST_MAX_FILE_BYTES) continue;
      yield { path: rel, text: fs.readFileSync(abs, "utf8") };
    } catch {
      // deleted since git listed it, or unreadable: not counted
    }
  }
}

/**
 * How many uses each forbid rule still has in the work tree (`forbidUses` over `coveredFiles`), one pass, one bounded
 * runner. Reads files only when `rules` is not empty. Never throws: if the file list cannot be read, every rule is
 * reported as timed out.
 */
export function existingUses(
  root: string,
  rules: readonly ForbidRule[],
  /** The configuration whose `exclude` list applies; the checkout's own when absent (read only when there are rules). */
  config?: CodePlumbConfig,
): ForbidUses[] {
  if (rules.length === 0) return [];
  const runner = new ForbidRunner(undefined, USES_JOB_BUDGET_MS, USES_RUN_BUDGET_MS, USES_STARTUP_MS);
  try {
    return forbidUses(runner, rules, coveredFiles(root, rules, config ?? loadConfig(resolvePaths(root))));
  } catch {
    return rules.map((r) => ({ rule: r.id, uses: 0, files: 0, timedOut: true }));
  } finally {
    runner.close();
  }
}
