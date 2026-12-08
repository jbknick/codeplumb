// Shared by the recipe tool tests: the `adapters` fixture as a throwaway repo with one open draft item.
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { heal } from "@codeplumb/core";
import { afterEach } from "vitest";
import { type Connected, connect, makeRepo, type Repo } from "./testkit.js";
import { resetRecipeRuns } from "./tools/recipeClaim.js";

const FIXTURE = join(dirname(fileURLToPath(import.meta.url)), "../../../fixtures/adapters");

function readTree(dir: string, base = dir, out: Record<string, string> = {}): Record<string, string> {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.name === "node_modules" || e.name === ".git") continue;
    const p = join(dir, e.name);
    if (e.isDirectory()) readTree(p, base, out);
    else out[p.slice(base.length + 1)] = readFileSync(p, "utf8");
  }
  return out;
}

export type Json = Record<string, unknown>;
export const repos: Repo[] = [];
export const conns: Connected[] = [];
export function registerCleanup(): void {
  afterEach(async () => {
    resetRecipeRuns();
    for (const c of conns.splice(0)) await c.close();
    for (const r of repos.splice(0)) r.cleanup();
  });
}

export async function setup(extra: Record<string, string> = {}) {
  const files = { ...readTree(FIXTURE), ...extra };
  const recipe = JSON.parse(files[".codeplumb/recipe.json"] as string) as Json;
  const hono = (recipe.rules as Json[]).find((r) => r.id === "hono-route") as Json;
  files[".codeplumb/recipe.json"] = JSON.stringify({
    ...recipe,
    rules: (recipe.rules as Json[]).filter((r) => r.id !== "hono-route"),
  });
  const repo = makeRepo(files);
  repos.push(repo);
  await heal(repo.paths);
  repo.withStore((s) =>
    s.db
      .prepare(
        "INSERT INTO recipe_work(id, repo, task, target, reasons, priority, status) VALUES (?, ?, 'draft', 'explore:test', '{}', 1, 'pending')",
      )
      .run(`draft:${s.repo()}:explore:test`, s.repo()),
  );
  const conn = await connect(repo, { getEmbedder: async () => undefined });
  conns.push(conn);
  return { repo, hono, ...conn };
}

/** The `adapters` fixture as it is (its recipe and lock approve every rule), with `extra` files laid over it. */
export async function setupFixture(extra: Record<string, string> = {}) {
  const repo = makeRepo({ ...readTree(FIXTURE), ...extra });
  repos.push(repo);
  await heal(repo.paths);
  const conn = await connect(repo, { getEmbedder: async () => undefined });
  conns.push(conn);
  return { repo, ...conn };
}
