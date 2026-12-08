import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { indexRepo } from "../indexer.js";
import { openStore } from "../store/index.js";
import { adoptRecipe } from "./promote.js";
import { RecipeSchema } from "./schema.js";
import { proposedRecipeText, proposeFromTemplates, RECIPE_TEMPLATES } from "./templates.js";
import { indexGraph, makeRepo, pathsFor } from "./testkit.js";

const here = dirname(fileURLToPath(import.meta.url));
const fixtures = join(here, "../../../../fixtures");

function readTree(root: string, dir = root, out: Record<string, string> = {}): Record<string, string> {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) readTree(root, p, out);
    else out[relative(root, p).split("\\").join("/")] = readFileSync(p, "utf8");
  }
  return out;
}

const stripRecipe = (files: Record<string, string>): Record<string, string> =>
  Object.fromEntries(Object.entries(files).filter(([p]) => !p.startsWith(".codeplumb/recipe")));

async function indexed(files: Record<string, string>) {
  const repo = await makeRepo(files);
  const paths = pathsFor(repo.dir);
  await indexRepo(paths, { layer: "main" });
  const store = openStore(paths.dbPath, { overlayPath: paths.overlayPath, repo: paths.repo });
  return { repo, paths, store };
}

describe("recipe templates", () => {
  it("every template is a valid recipe", () => {
    for (const t of RECIPE_TEMPLATES) {
      expect(t.dependency.length).toBeGreaterThan(0);
      expect(RecipeSchema.safeParse({ ...t.shell, rules: t.rules }).success, t.id).toBe(true);
      for (const rule of t.rules) {
        const deps = (rule.when as { dependency?: string[] } | undefined)?.dependency ?? [];
        expect(deps.every((d) => t.dependency.includes(d))).toBe(true);
      }
    }
  });

  it("no template rule comes from docs/recipes/", () => {
    const dir = join(here, "../../../../docs/recipes");
    const held = new Set<string>();
    for (const f of readdirSync(dir).filter((n) => n.endsWith(".json"))) {
      const j = JSON.parse(readFileSync(join(dir, f), "utf8")) as { rules?: unknown[] };
      for (const r of j.rules ?? []) held.add(JSON.stringify(r));
    }
    const sources = [
      "pnpm-turbo/.codeplumb/recipe.json",
      "adapters/.codeplumb/recipe.json",
      ...["chi", "gin", "nethttp", "sql"].map((n) => `go-recipes/${n}/.codeplumb/recipe.json`),
    ].flatMap((f) => (JSON.parse(readFileSync(join(fixtures, f), "utf8")) as { rules: unknown[] }).rules);
    const reference = new Set(sources.map((r) => JSON.stringify(r)));
    const heldOnly = new Set([...held].filter((r) => !reference.has(r)));
    for (const t of RECIPE_TEMPLATES) {
      for (const rule of t.rules) {
        expect(reference.has(JSON.stringify(rule)), `${t.id}/${String(rule.id)} is a fixture rule`).toBe(
          true,
        );
        // A rule the held-out recipes only share with a fixture reference recipe (it was copied from there) is allowed.
        expect(
          heldOnly.has(JSON.stringify(rule)),
          `${t.id}/${String(rule.id)} not only in docs/recipes`,
        ).toBe(false);
      }
    }
  });

  it("proposes rules on fixtures/adapters that give the reference graph once adopted", async () => {
    const files = readTree(join(fixtures, "adapters"));
    const reference = await indexGraph((await makeRepo(files)).dir);
    expect(reference.nodes.length).toBeGreaterThan(0);

    const { repo, paths, store } = await indexed(stripRecipe(files));
    try {
      const first = await proposeFromTemplates(store, paths);
      expect(Object.keys(first.proposed).sort()).toEqual(["drizzle", "hono", "tanstack-router"]);
      const rows = store.db
        .prepare("SELECT state, origin FROM recipe_rules WHERE repo = ?")
        .all(store.repo()) as { state: string; origin: string }[];
      expect(rows.length).toBe(Object.values(first.proposed).flat().length);
      expect(rows.every((r) => r.state === "proposed" && r.origin === "template")).toBe(true);
      const work = store.db
        .prepare("SELECT task, status FROM recipe_work WHERE repo = ? AND target LIKE 'rule:%'")
        .all(store.repo()) as { task: string; status: string }[];
      expect(work.length).toBe(rows.length);
      expect(work.every((w) => w.task === "review" && w.status === "pending")).toBe(true);

      // A second run adds nothing.
      expect((await proposeFromTemplates(store, paths)).proposed).toEqual({});

      const text = proposedRecipeText(store);
      expect(text).not.toBeNull();
      mkdirSync(join(repo.dir, ".codeplumb"), { recursive: true });
      writeFileSync(join(repo.dir, ".codeplumb/recipe.json"), text as string);
      expect((await adoptRecipe(paths)).wrote).toBe(true);
      repo.git(["add", "-A"]);
      repo.git(["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-m", "recipe"]);
    } finally {
      store.close();
    }
    const got = await indexGraph(repo.dir);
    const key = (g: typeof reference) =>
      JSON.stringify({
        nodes: g.nodes.map((n) => n.id).sort(),
        edges: g.edges.map((e) => `${e.kind}|${e.src}|${e.dst}`).sort(),
      });
    const a = JSON.parse(key(got)) as { nodes: string[]; edges: string[] };
    const b = JSON.parse(key(reference)) as { nodes: string[]; edges: string[] };
    expect({
      nodesMissing: b.nodes.filter((x) => !a.nodes.includes(x)),
      nodesExtra: a.nodes.filter((x) => !b.nodes.includes(x)),
      edgesMissing: b.edges.filter((x) => !a.edges.includes(x)),
      edgesExtra: a.edges.filter((x) => !b.edges.includes(x)),
    }).toEqual({ nodesMissing: [], nodesExtra: [], edgesMissing: [], edgesExtra: [] });
  });

  it("proposes nothing for a repo with none of the dependencies", async () => {
    const { paths, store } = await indexed({
      "package.json": JSON.stringify({ name: "plain", dependencies: { lodash: "^4.0.0" } }),
      "src/a.ts": "export const a = 1;\n",
    });
    try {
      expect((await proposeFromTemplates(store, paths)).proposed).toEqual({});
      expect(store.db.prepare("SELECT COUNT(*) AS n FROM recipe_rules").get()).toEqual({ n: 0 });
    } finally {
      store.close();
    }
  });

  it("leaves a dependency alone when an approved rule already names it", async () => {
    const { paths, store } = await indexed(readTree(join(fixtures, "adapters")));
    try {
      expect((await proposeFromTemplates(store, paths)).proposed).toEqual({});
    } finally {
      store.close();
    }
  });
});
