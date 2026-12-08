import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { RecipeSource } from "./load.js";
import type { Recipe } from "./schema.js";
import { zodMessage } from "./schema.js";

/** The recipe lock `.codeplumb/recipe.lock.json` (spec sections 4, 5, 7): which rules were reviewed, and how. */
export const RECIPE_LOCK_PATH = ".codeplumb/recipe.lock.json";

/** Bumped when a helper or an emit changes meaning (spec section 5). */
export const RECIPE_ENGINE_VERSION = 1;

const sha256 = z.string().regex(/^[0-9a-f]{64}$/);
const modelName = z.enum(["haiku", "sonnet", "opus"]);

export const RecipeLockSchema = z.strictObject({
  version: z.literal(1),
  engine: z.number().int().min(1),
  shell: z.strictObject({ hash: sha256, revision: z.number().int().min(1) }),
  rules: z.record(
    z.string().min(1),
    z.strictObject({
      hash: sha256,
      revision: z.number().int().min(1),
      origin: z.enum(["template", "model", "human"]),
      drafted: z.strictObject({ model: modelName.optional(), template: z.string().min(1).optional() }),
      review: z.strictObject({
        by: z.enum(["model", "human"]),
        model: modelName.optional(),
        independent: z.boolean(),
        sampled: z.number().int().min(0),
        correct: z.number().int().min(0),
      }),
      evidence: z.strictObject({
        sha: z.string().regex(/^[0-9a-f]{40}$/),
        matches: z.number().int().min(0),
        nodes: z.record(z.string().min(1), z.number().int().min(0)),
      }),
    }),
  ),
  dismissed: z.array(z.string().regex(/^[0-9a-f]+$/)),
});
export type RecipeLock = z.infer<typeof RecipeLockSchema>;

export interface LoadedRecipeLock {
  /** Null when the file is absent, is not JSON, or fails the schema. */
  lock: RecipeLock | null;
  /** One message for an invalid lock, none for an absent one. */
  errors: string[];
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(value).sort()) {
      const v = (value as Record<string, unknown>)[k];
      if (v !== undefined) out[k] = sortKeys(v);
    }
    return out;
  }
  return value;
}

/** JSON with object keys sorted at every depth and no whitespace. Undefined members are left out. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortKeys(value));
}

const hashOf = (value: unknown): string => createHash("sha256").update(canonicalJson(value)).digest("hex");

export const ruleHash = (rule: Recipe["rules"][number]): string => hashOf(rule);

/** Covers every top-level recipe key except `rules`. */
export function shellHash(recipe: Recipe): string {
  const { rules: _rules, ...shell } = recipe;
  return hashOf(shell);
}

function readText(root: string, source: RecipeSource): string | null {
  if ("layer" in source && source.layer === "working") {
    try {
      return readFileSync(join(root, RECIPE_LOCK_PATH), "utf8");
    } catch {
      return null;
    }
  }
  const ref = "ref" in source ? source.ref : "HEAD";
  try {
    return execFileSync("git", ["show", `${ref}:${RECIPE_LOCK_PATH}`], {
      cwd: root,
      encoding: "utf8",
      maxBuffer: 1 << 26,
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch {
    return null;
  }
}

export function parseRecipeLock(text: string): LoadedRecipeLock {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    return {
      lock: null,
      errors: [`recipe lock ${RECIPE_LOCK_PATH} ignored: not JSON (${(err as Error).message})`],
    };
  }
  const parsed = RecipeLockSchema.safeParse(raw);
  if (!parsed.success) {
    return { lock: null, errors: [`recipe lock ${RECIPE_LOCK_PATH} ignored: ${zodMessage(parsed.error)}`] };
  }
  return { lock: parsed.data, errors: [] };
}

/** Reads the lock from the same source as the recipe. Never throws; an invalid lock gives `null` and one error. */
export function loadRecipeLock(root: string, source: RecipeSource): LoadedRecipeLock {
  const text = readText(root, source);
  if (text === null) return { lock: null, errors: [] };
  return parseRecipeLock(text);
}

/**
 * Each rule is `approved` when the lock holds its current hash and the shell hash matches, else `unapproved`. A shell
 * hash mismatch makes every rule unapproved. With no lock every rule is unapproved.
 */
export function ruleStates(recipe: Recipe, lock: RecipeLock | null): Map<string, "approved" | "unapproved"> {
  const out = new Map<string, "approved" | "unapproved">();
  const shellOk = lock !== null && lock.shell.hash === shellHash(recipe);
  for (const rule of recipe.rules) {
    const entry = lock?.rules[rule.id];
    out.set(
      rule.id,
      shellOk && entry !== undefined && entry.hash === ruleHash(rule) ? "approved" : "unapproved",
    );
  }
  return out;
}

/** Sorted keys, two-space indent, trailing newline: byte-stable for a given lock. */
export function serializeLock(lock: RecipeLock): string {
  return `${JSON.stringify(sortKeys(lock), null, 2)}\n`;
}
