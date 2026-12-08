import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { loadRecipeLock, RECIPE_ENGINE_VERSION, ruleStates } from "./lock.js";
import { MAX_TEXT_RULES, type Recipe, RecipeShellSchema, ruleSchemaFor, zodMessage } from "./schema.js";

export const RECIPE_PATH = ".codeplumb/recipe.json";

/** Which copy of the recipe to read: the one at `HEAD`, the one on disk, or the one at a git ref (review). */
export type RecipeSource = { layer: "main" } | { layer: "working" } | { ref: string };

export interface LoadedRecipe {
  /** Null when the file is absent, is not JSON, or fails the top-level schema. */
  recipe: Recipe | null;
  /** One entry per problem, without the `CodePlumb: ` prefix. Empty with `recipe: null` means there is no recipe file. */
  errors: string[];
  /** Ids of the rules dropped for failing their own schema (a rule with no readable id is `#<position>`). */
  skipped?: string[];
  /** Ids of the rules in the file that the lock does not approve; they are left out of `recipe`. */
  unapproved: string[];
  /**
   * Ids of the approved rules the lock marks `stale` on its own: the lock was written by another engine version
   * (`engine_changed`). They still apply. The other drift signals need the index (`recipeDrift`).
   */
  stale?: string[];
  /** True when the recipe has no lock file at all, so its rules apply for one release (spec section 5). */
  unlocked?: boolean;
}

export interface LoadRecipeOptions {
  /** Apply only the rules the lock approves (default true; config `recipes.requireApproval`). */
  requireApproval?: boolean;
}

function readText(root: string, source: RecipeSource): string | null {
  if ("layer" in source && source.layer === "working") {
    try {
      return readFileSync(join(root, RECIPE_PATH), "utf8");
    } catch {
      return null;
    }
  }
  const ref = "ref" in source ? source.ref : "HEAD";
  try {
    return execFileSync("git", ["show", `${ref}:${RECIPE_PATH}`], {
      cwd: root,
      encoding: "utf8",
      maxBuffer: 1 << 26,
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch {
    return null;
  }
}

/**
 * Reads and validates `.codeplumb/recipe.json`. A file that is not JSON or fails the top-level schema gives
 * `recipe: null` and one error. A rule that fails its own schema is dropped with an error naming its id and the zod
 * message, and the rest runs.
 */
export function loadRecipe(root: string, source: RecipeSource, opts: LoadRecipeOptions = {}): LoadedRecipe {
  const text = readText(root, source);
  if (text === null) return { recipe: null, errors: [], unapproved: [] };
  const loaded = parseRecipe(text);
  if (loaded.recipe === null || opts.requireApproval === false) return loaded;
  return applyApproval(loaded, loaded.recipe, loadRecipeLock(root, source));
}

/**
 * Keeps the rules the lock approves. A recipe with no lock file at all keeps every rule for one release and says so;
 * a lock that is present but invalid approves nothing.
 */
function applyApproval(
  loaded: LoadedRecipe,
  recipe: Recipe,
  lockResult: ReturnType<typeof loadRecipeLock>,
): LoadedRecipe {
  if (lockResult.lock === null && lockResult.errors.length === 0) return { ...loaded, unlocked: true };
  const states = ruleStates(recipe, lockResult.lock);
  const unapproved = recipe.rules.filter((r) => states.get(r.id) !== "approved").map((r) => r.id);
  const kept = recipe.rules.filter((r) => states.get(r.id) === "approved");
  return {
    ...loaded,
    recipe: { ...recipe, rules: kept },
    errors: [...loaded.errors, ...lockResult.errors],
    unapproved,
    ...(lockResult.lock && lockResult.lock.engine !== RECIPE_ENGINE_VERSION
      ? { stale: kept.map((r) => r.id) }
      : {}),
  };
}

export function parseRecipe(text: string): LoadedRecipe {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    return {
      recipe: null,
      errors: [`recipe ${RECIPE_PATH} ignored: not JSON (${(err as Error).message})`],
      unapproved: [],
    };
  }
  const shell = RecipeShellSchema.safeParse(raw);
  if (!shell.success) {
    return {
      recipe: null,
      errors: [`recipe ${RECIPE_PATH} ignored: ${zodMessage(shell.error)}`],
      unapproved: [],
    };
  }
  const errors: string[] = [];
  const skipped: string[] = [];
  const rules: Recipe["rules"] = [];
  const seen = new Set<string>();
  let textRules = 0;
  shell.data.rules.forEach((r, i) => {
    const rule = ruleSchemaFor(r).safeParse(r);
    const id =
      typeof (r as { id?: unknown } | null)?.id === "string" ? (r as { id: string }).id : `#${i + 1}`;
    if (!rule.success) {
      errors.push(`recipe rule ${id} skipped: ${zodMessage(rule.error)}`);
      skipped.push(id);
      return;
    }
    if (seen.has(rule.data.id)) {
      errors.push(`recipe rule ${id} skipped: duplicate rule id`);
      skipped.push(id);
      return;
    }
    if (rule.data.language === "text" && ++textRules > MAX_TEXT_RULES) {
      errors.push(`recipe rule ${id} skipped: more than ${MAX_TEXT_RULES} text rules`);
      skipped.push(id);
      return;
    }
    seen.add(rule.data.id);
    rules.push(rule.data);
  });
  return { recipe: { ...shell.data, rules }, errors, skipped, unapproved: [] };
}

/**
 * The stderr lines `codeplumb init` and `codeplumb index` print for a loaded recipe (spec section 5): one per problem
 * with a recipe that is present. A repo with no recipe file gets none: it is not an error, and the built-in adapters
 * still map what they know.
 */
export function recipeNotes(loaded: LoadedRecipe): string[] {
  const notes = loaded.errors.map((e) => `CodePlumb: ${e}`);
  for (const id of loaded.unapproved) {
    notes.push(
      `CodePlumb: recipe rule ${id} not applied: not approved (run codeplumb recipe adopt, or /codeplumb:sync)`,
    );
  }
  if (loaded.unlocked) notes.push(`CodePlumb: ${RECIPE_NO_LOCK_NOTE}`);
  return notes;
}

/** Printed once per run for a recipe with no lock file; its rules still apply for this release. */
export const RECIPE_NO_LOCK_NOTE =
  "recipe has no lock file (.codeplumb/recipe.lock.json): its rules are applied for now, but a later release will apply only approved rules (run codeplumb recipe adopt)";
