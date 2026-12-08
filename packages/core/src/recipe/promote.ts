import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { loadConfig } from "../config/index.js";
import type { CodePlumbPaths } from "../paths/index.js";
import { type GateDeps, type GateReport, runGate } from "./gate.js";
import { parseRecipe, RECIPE_PATH } from "./load.js";
import {
  parseRecipeLock,
  RECIPE_ENGINE_VERSION,
  RECIPE_LOCK_PATH,
  type RecipeLock,
  ruleHash,
  ruleStates,
  serializeLock,
  shellHash,
} from "./lock.js";

/** Writes `text` to `file` through a temp file in the same directory, then renames it over `file`. */
export function writeFileAtomic(file: string, text: string): void {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, text, { flag: "wx" });
  renameSync(tmp, file);
}

function headSha(root: string): string {
  try {
    const out = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (/^[0-9a-f]{40}$/.test(out)) return out;
  } catch {
    // no commit yet
  }
  return "0".repeat(40);
}

/**
 * The lock after approving `adopt` (rule ids with their gate reports). Entries are replaced per rule; a changed shell
 * drops every other entry, since the shell edit made them unapproved and adopting one rule must not revive the rest.
 */
export function adoptIntoLock(
  prev: RecipeLock | null,
  recipe: NonNullable<ReturnType<typeof parseRecipe>["recipe"]>,
  adopt: GateReport["rules"],
  sha: string,
): RecipeLock {
  const shell = shellHash(recipe);
  const shellSame = prev !== null && prev.shell.hash === shell;
  const rules: RecipeLock["rules"] = shellSame && prev ? { ...prev.rules } : {};
  const known = new Set(recipe.rules.map((r) => r.id));
  for (const id of Object.keys(rules)) if (!known.has(id)) delete rules[id];
  for (const g of adopt) {
    const rule = recipe.rules.find((r) => r.id === g.id);
    if (!rule) continue;
    rules[g.id] = {
      hash: ruleHash(rule),
      revision: (prev?.rules[g.id]?.revision ?? 0) + 1,
      origin: "human",
      drafted: {},
      review: { by: "human", independent: false, sampled: 0, correct: 0 },
      evidence: { sha, matches: g.matches, nodes: { ...g.nodes } },
    };
  }
  const sorted: RecipeLock["rules"] = {};
  for (const id of Object.keys(rules).sort()) sorted[id] = rules[id] as RecipeLock["rules"][string];
  return {
    version: 1,
    engine: RECIPE_ENGINE_VERSION,
    shell: {
      hash: shell,
      revision: shellSame && prev ? prev.shell.revision : (prev?.shell.revision ?? 0) + 1,
    },
    rules: sorted,
    dismissed: prev?.dismissed ?? [],
  };
}

export interface AdoptResult {
  /** The gate report of the rules that were put through it. */
  report: GateReport;
  /** Ids written to the lock. */
  adopted: string[];
  /** Named ids that are not in the recipe. */
  unknown: string[];
  /** Named ids that were already approved and left alone. */
  alreadyApproved: string[];
  /** True when the lock file was written. */
  wrote: boolean;
  errors: string[];
}

/**
 * `codeplumb recipe adopt`: gates the unapproved rules of `.codeplumb/recipe.json` (or those named) as a human's and
 * writes their lock entries. Writes nothing when a named rule fails the gate or is unknown; never runs git writes.
 */
export async function adoptRecipe(
  paths: CodePlumbPaths,
  opts: { ruleIds?: readonly string[] } = {},
  deps: GateDeps = {},
): Promise<AdoptResult> {
  const empty: GateReport = { rules: [], nodesHash: "" };
  const fail = (errors: string[], extra: Partial<AdoptResult> = {}): AdoptResult => ({
    report: empty,
    adopted: [],
    unknown: [],
    alreadyApproved: [],
    wrote: false,
    errors,
    ...extra,
  });
  let text: string;
  try {
    text = readFileSync(join(paths.root, RECIPE_PATH), "utf8");
  } catch {
    return fail([`cannot read ${RECIPE_PATH}`]);
  }
  const loaded = parseRecipe(text);
  const recipe = loaded.recipe;
  if (!recipe) return fail(loaded.errors);

  let prev: RecipeLock | null = null;
  try {
    const parsed = parseRecipeLock(readFileSync(join(paths.root, RECIPE_LOCK_PATH), "utf8"));
    prev = parsed.lock;
  } catch {
    // no lock yet
  }
  const states = ruleStates(recipe, prev);
  const ids = recipe.rules.map((r) => r.id);
  const named = opts.ruleIds && opts.ruleIds.length > 0 ? [...new Set(opts.ruleIds)] : undefined;
  const unknown = (named ?? []).filter((id) => !ids.includes(id));
  if (unknown.length > 0)
    return fail(
      unknown.map((id) => `no rule ${id} in ${RECIPE_PATH}`),
      { unknown },
    );
  const alreadyApproved = (named ?? []).filter((id) => states.get(id) === "approved");
  const todo = (named ?? ids).filter((id) => states.get(id) !== "approved");
  if (todo.length === 0) return fail([], { alreadyApproved });

  const config = loadConfig(paths);
  const report = await runGate(
    paths,
    text,
    { origin: "human", ruleIds: todo, minMatches: config.recipes.minMatches },
    deps,
  );
  const passed = report.rules.filter((r) => r.passed);
  const failed = report.rules.filter((r) => !r.passed);
  if (named && failed.length > 0) return { ...fail([]), report, alreadyApproved };
  if (passed.length === 0) return { ...fail([]), report, alreadyApproved };

  const lock = adoptIntoLock(prev, recipe, passed, headSha(paths.root));
  writeFileAtomic(join(paths.root, RECIPE_LOCK_PATH), serializeLock(lock));
  return { report, adopted: passed.map((r) => r.id), unknown: [], alreadyApproved, wrote: true, errors: [] };
}
