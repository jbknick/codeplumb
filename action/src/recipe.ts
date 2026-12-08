// The recipe section's data: what the comment says about the repository's recipe, worked out from
// `codeplumb recipe drift --base --head --json` and the recipe and lock files of the two commits (read with `git show`).
// Everything here is ids, paths and counts. No text written by a model is read, and no model is called.
import type { RecipeState } from "./comment.js";

interface DriftEntryJson {
  rule_id: string;
  reason: string;
  shape_key?: string;
  examples?: string[];
}

/** The part of `codeplumb recipe drift --base --head --json` that the Action reads. */
export interface DriftJson {
  head: DriftEntryJson[];
  introduced: DriftEntryJson[];
}

export interface RecipeFiles {
  /** `.codeplumb/recipe.json` at the head commit; null when the file is absent. */
  headRecipe: string | null;
  headLock: string | null;
  baseLock: string | null;
}

/** The state of a repository with no committed recipe. */
export const NO_RECIPE: RecipeState = {
  state: "none",
  approved: 0,
  stale: 0,
  unapproved: 0,
  verifies: true,
  changed: [],
  uncovered: [],
};

/** The state of a repository whose rules are all approved and verify. */
export const APPROVED: RecipeState = { ...NO_RECIPE, state: "approved", approved: 1 };

function parseJson(text: string | null): unknown {
  if (text === null) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** Rule id to lock hash, from a lock file's text; empty when the file is absent or not a lock. */
function lockHashes(text: string | null): Map<string, string> {
  const out = new Map<string, string>();
  const lock = parseJson(text);
  if (!isRecord(lock) || !isRecord(lock.rules)) return out;
  for (const [id, entry] of Object.entries(lock.rules)) {
    if (isRecord(entry) && typeof entry.hash === "string") out.set(id, entry.hash);
  }
  return out;
}

function ruleIds(text: string | null): string[] {
  const recipe = parseJson(text);
  if (!isRecord(recipe) || !Array.isArray(recipe.rules)) return [];
  const ids: string[] = [];
  for (const r of recipe.rules) if (isRecord(r) && typeof r.id === "string") ids.push(r.id);
  return ids;
}

/** `path:line` split at the last colon; a site with no line reads line 0. */
function splitSite(site: string): { path: string; line: number } {
  const i = site.lastIndexOf(":");
  const line = i < 0 ? Number.NaN : Number(site.slice(i + 1));
  return Number.isInteger(line) && line >= 0 ? { path: site.slice(0, i), line } : { path: site, line: 0 };
}

const shortHash = (h: string | undefined): string => (h === undefined ? "none" : h.slice(0, 8));

/** Parses the output of `recipe drift --json`; null when it is not the expected object. */
export function parseDrift(stdout: string): DriftJson | null {
  const j = parseJson(stdout);
  if (!isRecord(j) || !Array.isArray(j.head) || !Array.isArray(j.introduced)) return null;
  const clean = (list: unknown[]): DriftEntryJson[] =>
    list.flatMap((e) =>
      isRecord(e) && typeof e.rule_id === "string" && typeof e.reason === "string"
        ? [
            {
              rule_id: e.rule_id,
              reason: e.reason,
              ...(typeof e.shape_key === "string" ? { shape_key: e.shape_key } : {}),
              ...(Array.isArray(e.examples)
                ? { examples: e.examples.filter((x): x is string => typeof x === "string") }
                : {}),
            },
          ]
        : [],
    );
  return { head: clean(j.head), introduced: clean(j.introduced) };
}

/**
 * The recipe state of the head commit. `drift` is null when the drift command could not run: the state is then taken
 * from the files alone and `verifies` is null (not checked).
 */
export function buildRecipeState(files: RecipeFiles, drift: DriftJson | null): RecipeState {
  const ids = ruleIds(files.headRecipe);
  if (files.headRecipe === null || ids.length === 0) return NO_RECIPE;
  const headLock = lockHashes(files.headLock);
  const baseLock = lockHashes(files.baseLock);
  const entries = drift?.head ?? [];
  const shellChanged = entries.some((e) => e.rule_id === "*" && e.reason === "rule_changed");
  const unapprovedIds = new Set(
    shellChanged || files.headLock === null
      ? ids
      : [
          ...ids.filter((id) => !headLock.has(id)),
          ...entries.filter((e) => e.reason === "rule_changed" && e.rule_id !== "*").map((e) => e.rule_id),
        ].filter((id) => ids.includes(id)),
  );
  const staleIds = new Set(
    entries
      .filter((e) => e.reason !== "rule_changed" && e.rule_id !== "*" && e.rule_id !== "")
      .map((e) => e.rule_id)
      .filter((id) => ids.includes(id) && !unapprovedIds.has(id)),
  );
  const uncovered = entries
    .filter((e) => e.reason === "uncovered_sites")
    .flatMap((e) => (e.examples ?? []).map((site) => ({ ...splitSite(site), probe: e.shape_key ?? "" })));
  const changed = [...new Set([...baseLock.keys(), ...headLock.keys()])]
    .sort()
    .filter((id) => baseLock.get(id) !== headLock.get(id))
    .map((id) => ({ rule_id: id, from: shortHash(baseLock.get(id)), to: shortHash(headLock.get(id)) }));
  const entryWorks = entries.every((e) => e.reason !== "rule_changed" && e.reason !== "example_failed");
  const state =
    unapprovedIds.size > 0 ? "unapproved" : staleIds.size > 0 || uncovered.length > 0 ? "stale" : "approved";
  return {
    state,
    approved: ids.length - unapprovedIds.size,
    stale: staleIds.size,
    unapproved: unapprovedIds.size,
    verifies: drift === null ? null : entryWorks && unapprovedIds.size === 0,
    changed,
    uncovered,
  };
}
