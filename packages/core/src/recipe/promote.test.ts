import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { GateDeps } from "./gate.js";
import { loadRecipe, RECIPE_NO_LOCK_NOTE, recipeNotes } from "./load.js";
import { parseRecipeLock, RECIPE_LOCK_PATH } from "./lock.js";
import { adoptRecipe } from "./promote.js";
import { makeRepo, pathsFor } from "./testkit.js";

const rule = (id: string, pattern = "new Hono($$$A)") => ({
  id,
  language: "typescript",
  rule: { pattern },
  emit: { kind: "router" },
  examples: { match: ["new Hono()"], noMatch: ["new Other()"] },
});
const recipeText = (rules: unknown[], helpers: unknown[] = []) =>
  JSON.stringify({ version: 1, helpers, rules });
const SRC = "const a = new Hono();\nconst b = new Hono();\n";
const fakeGraph: GateDeps = {
  graph: async () => ({
    nodes: ["a", "b"].map((id) => ({
      id,
      kind: "endpoint",
      label: id,
      file: "src/app.ts",
      unreadable: false,
      rules: ["a", "b"],
    })),
    edges: [],
  }),
};

async function repoWith(rules: unknown[], helpers: unknown[] = []) {
  const repo = await makeRepo({
    "package.json": "{}",
    "src/app.ts": SRC,
    ".codeplumb/recipe.json": recipeText(rules, helpers),
  });
  return repo;
}
const ids = (dir: string, opts?: { requireApproval?: boolean }) =>
  loadRecipe(dir, { layer: "working" }, opts).recipe?.rules.map((r) => r.id);

describe("an index applies only approved rules", () => {
  it("a recipe with no lock applies every rule for one release and says so", async () => {
    const repo = await repoWith([rule("a"), rule("b", "new Other($$$A)")]);
    const loaded = loadRecipe(repo.dir, { layer: "working" });
    expect(loaded.recipe?.rules).toHaveLength(2);
    expect(loaded.unlocked).toBe(true);
    expect(recipeNotes(loaded)).toEqual([`CodePlumb: ${RECIPE_NO_LOCK_NOTE}`]);
  });

  it("adopt approves the rules, and the notes then say nothing", async () => {
    const repo = await repoWith([rule("a"), rule("b", "new Hono()")]);
    const r = await adoptRecipe(pathsFor(repo.dir), {}, fakeGraph);
    expect(r.errors).toEqual([]);
    expect(r.adopted).toEqual(["a", "b"]);
    const lock = parseRecipeLock(readFileSync(join(repo.dir, RECIPE_LOCK_PATH), "utf8")).lock;
    expect(Object.keys(lock?.rules ?? {})).toEqual(["a", "b"]);
    expect(lock?.rules.a?.origin).toBe("human");
    expect(lock?.rules.a?.review).toEqual({ by: "human", independent: false, sampled: 0, correct: 0 });
    const loaded = loadRecipe(repo.dir, { layer: "working" });
    expect(loaded.recipe?.rules).toHaveLength(2);
    expect(loaded.unapproved).toEqual([]);
    expect(recipeNotes(loaded)).toEqual([]);
  });

  it("a rule the lock does not list is left out, with one stderr line per rule", async () => {
    const repo = await repoWith([rule("a")]);
    await adoptRecipe(pathsFor(repo.dir), {}, fakeGraph);
    writeFileSync(join(repo.dir, ".codeplumb/recipe.json"), recipeText([rule("a"), rule("c")]));
    const loaded = loadRecipe(repo.dir, { layer: "working" });
    expect(loaded.recipe?.rules.map((x) => x.id)).toEqual(["a"]);
    expect(recipeNotes(loaded)).toEqual([
      "CodePlumb: recipe rule c not applied: not approved (run codeplumb recipe adopt, or /codeplumb:sync)",
    ]);
    expect(ids(repo.dir, { requireApproval: false })).toEqual(["a", "c"]);
  });

  it("a hand edit of one rule drops only that rule; an edit of helpers drops all", async () => {
    const repo = await repoWith([rule("a"), rule("b", "new Hono()")]);
    await adoptRecipe(pathsFor(repo.dir), {}, fakeGraph);
    writeFileSync(
      join(repo.dir, ".codeplumb/recipe.json"),
      recipeText([rule("a", "new Hono($A)"), rule("b", "new Hono()")]),
    );
    expect(ids(repo.dir)).toEqual(["b"]);
    writeFileSync(
      join(repo.dir, ".codeplumb/recipe.json"),
      recipeText([rule("a"), rule("b", "new Hono()")], ["const-strings"]),
    );
    expect(ids(repo.dir)).toEqual([]);
  });

  it("the lock is read from the same source: HEAD for main", async () => {
    const repo = await repoWith([rule("a")]);
    await adoptRecipe(pathsFor(repo.dir), {}, fakeGraph);
    expect(loadRecipe(repo.dir, { layer: "main" }).unlocked).toBe(true);
    repo.git(["add", "-A", "-f"]);
    repo.git(["commit", "-q", "-m", "lock"]);
    const main = loadRecipe(repo.dir, { layer: "main" });
    expect(main.unlocked).toBeUndefined();
    expect(main.recipe?.rules).toHaveLength(1);
  });

  it("an invalid lock approves nothing", async () => {
    const repo = await repoWith([rule("a")]);
    mkdirSync(join(repo.dir, ".codeplumb"), { recursive: true });
    writeFileSync(join(repo.dir, RECIPE_LOCK_PATH), "{ nope");
    const loaded = loadRecipe(repo.dir, { layer: "working" });
    expect(loaded.recipe?.rules).toEqual([]);
    expect(loaded.unapproved).toEqual(["a"]);
  });
});

describe("recipe adopt", () => {
  it("writes nothing when a named rule fails the gate or does not exist", async () => {
    const repo = await repoWith([rule("a"), rule("bad", "new Hono($A)")]);
    const bad = await repoWith([{ ...rule("bad"), examples: { match: [], noMatch: [] } }]);
    const r = await adoptRecipe(pathsFor(bad.dir), { ruleIds: ["bad"] }, fakeGraph);
    expect(r.wrote).toBe(false);
    expect(r.report.rules[0]?.failed).toContain("examples");
    expect(() => readFileSync(join(bad.dir, RECIPE_LOCK_PATH))).toThrow();
    const missing = await adoptRecipe(pathsFor(repo.dir), { ruleIds: ["nope"] }, fakeGraph);
    expect(missing.wrote).toBe(false);
    expect(missing.unknown).toEqual(["nope"]);
    expect(() => readFileSync(join(repo.dir, RECIPE_LOCK_PATH))).toThrow();
  });

  it("is byte-stable and adopting one named rule leaves the others unapproved", async () => {
    const repo = await repoWith([rule("a"), rule("b", "new Hono()")]);
    const first = await adoptRecipe(pathsFor(repo.dir), { ruleIds: ["b"] }, fakeGraph);
    expect(first.adopted).toEqual(["b"]);
    expect(ids(repo.dir)).toEqual(["b"]);
    await adoptRecipe(pathsFor(repo.dir), {}, fakeGraph);
    const text = readFileSync(join(repo.dir, RECIPE_LOCK_PATH), "utf8");
    expect(text.endsWith("}\n")).toBe(true);
    const again = await adoptRecipe(pathsFor(repo.dir), {}, fakeGraph);
    expect(again.wrote).toBe(false);
    expect(readFileSync(join(repo.dir, RECIPE_LOCK_PATH), "utf8")).toBe(text);
  });
});
