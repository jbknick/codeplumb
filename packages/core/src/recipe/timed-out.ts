import { existsSync } from "node:fs";
import Database from "better-sqlite3";
import type { Store } from "../store/repo.js";
import type { Layer } from "../types.js";

/**
 * Recipe rules that an index run skipped because their regexes ran out of time (#497). Their results may be missing,
 * so the repo's rules of the last run are kept in `meta`, per layer, until a later run of that layer completes them.
 */

export interface TimedOutRule {
  rule: string;
  /** Which time limit was hit, as the stderr skip line says it. */
  why: string;
}

export interface SkippedRule extends TimedOutRule {
  repo: string;
  layer: Layer;
}

const metaKey = (layer: Layer, repo: string): string => `recipe_timed_out:${layer}:${repo}`;

/** Replaces the stored list with that of this run; every run of the recipe adapter reads the whole tree. */
export function saveTimedOutRules(
  store: Store,
  layer: Layer,
  repo: string,
  rules: readonly TimedOutRule[],
): void {
  const stored = store.getMeta(metaKey(layer, repo));
  const next = JSON.stringify(rules);
  if (next !== (stored ?? "[]")) store.setMeta(metaKey(layer, repo), next);
}

/** The stored rules of one repo and layer. */
export function storedTimedOutRules(db: Database.Database, layer: Layer, repo: string): SkippedRule[] {
  const row = db.prepare("SELECT value FROM meta WHERE key = ?").get(metaKey(layer, repo)) as
    | { value: string }
    | undefined;
  return row ? (JSON.parse(row.value) as TimedOutRule[]).map((r) => ({ ...r, repo, layer })) : [];
}

/**
 * The rules still skipped in the store at `dbPath`, read without creating or migrating it; empty when there is no
 * store or it cannot be read. A working-layer list counts only while the repo has working rows.
 */
export function readTimedOutRules(dbPath: string, repos: readonly string[]): SkippedRule[] {
  if (!existsSync(dbPath)) return [];
  let db: Database.Database | undefined;
  try {
    const open = new Database(dbPath, { readonly: true, fileMustExist: true, timeout: 5000 });
    db = open;
    const hasWorking = (repo: string): boolean =>
      open.prepare("SELECT 1 FROM files WHERE layer = 'working' AND repo = ? LIMIT 1").get(repo) !==
      undefined;
    return repos.flatMap((repo) => [
      ...storedTimedOutRules(open, "main", repo),
      ...(hasWorking(repo) ? storedTimedOutRules(open, "working", repo) : []),
    ]);
  } catch {
    return [];
  } finally {
    db?.close();
  }
}
