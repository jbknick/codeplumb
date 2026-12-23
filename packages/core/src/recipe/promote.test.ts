import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { indexRepo } from "../indexer.js";
import { openStore } from "../store/index.js";
import { dismissedMetaKey } from "./draft.js";
import type { GateDeps } from "./gate.js";
import { loadRecipe, RECIPE_NO_LOCK_NOTE, recipeNotes } from "./load.js";
import { parseRecipeLock, RECIPE_LOCK_PATH } from "./lock.js";
import { adoptRecipe, lineDiff, promoteRecipe, rejectRule } from "./promote.js";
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

// ---- promote / reject ----

async function storeWith(
  rows: { id: string; rule: unknown; shell?: unknown; state?: string; by?: string }[],
  files: Record<string, string> = {},
) {
  const repo = await makeRepo({ "package.json": "{}", "src/app.ts": SRC, ...files });
  const paths = pathsFor(repo.dir);
  await indexRepo(paths, { layer: "main" });
  const store = openStore(paths.dbPath, { overlayPath: paths.overlayPath, repo: paths.repo });
  const gate = JSON.stringify({
    id: "x",
    passed: true,
    failed: [],
    matches: 2,
    emits: 2,
    nodes: { endpoint: 2 },
  });
  for (const r of rows) {
    store.db
      .prepare(
        `INSERT INTO recipe_rules(repo, rule_id, revision, rule_hash, body, shell, state, origin, gate, review, drafted_by, reviewed_by)
         VALUES (?, ?, 1, 'h', ?, ?, ?, 'model', ?, ?, 'worker-sonnet', ?)`,
      )
      .run(
        store.repo(),
        r.id,
        JSON.stringify(r.rule),
        JSON.stringify(r.shell ?? { version: 1, helpers: [] }),
        r.state ?? "approved",
        gate,
        JSON.stringify({ outcome: "approved", sampled: 6, correct: 6 }),
        r.by ?? "reviewer-opus",
      );
  }
  return { repo, paths, store };
}
const read = (dir: string, f: string) => readFileSync(join(dir, f), "utf8");

describe("recipe promote", () => {
  it("writes both files for two approved rules, then says nothing to promote", async () => {
    const { repo, paths, store } = await storeWith([
      { id: "b", rule: rule("b", "new Hono()") },
      { id: "a", rule: rule("a") },
    ]);
    const r = promoteRecipe(paths);
    expect(r.errors).toEqual([]);
    expect(r.added).toEqual(["a", "b"]);
    expect(r.wrote).toBe(true);
    const recipe = JSON.parse(read(repo.dir, ".codeplumb/recipe.json"));
    expect(recipe.version).toBe(1);
    expect(recipe.rules.map((x: { id: string }) => x.id)).toEqual(["a", "b"]);
    const lock = parseRecipeLock(read(repo.dir, RECIPE_LOCK_PATH)).lock;
    expect(Object.keys(lock?.rules ?? {})).toEqual(["a", "b"]);
    expect(lock?.rules.a).toMatchObject({
      origin: "model",
      revision: 1,
      drafted: { model: "sonnet" },
      review: { by: "model", model: "opus", independent: true, sampled: 6, correct: 6 },
      evidence: { matches: 2, nodes: { endpoint: 2 } },
    });
    const promoted = store.db.prepare("SELECT promoted FROM recipe_rules").all() as { promoted: number }[];
    expect(promoted.every((p) => p.promoted === 1)).toBe(true);
    store.close();
    expect(promoteRecipe(paths)).toMatchObject({ added: [], updated: [], wrote: false, changes: [] });
    // the next working-layer index applies them
    const loaded = loadRecipe(repo.dir, { layer: "working" });
    expect(loaded.recipe?.rules.map((x) => x.id)).toEqual(["a", "b"]);
    expect(loaded.unapproved).toEqual([]);
    expect((await indexRepo(paths, { layer: "working" })).recipeNotes).toEqual([]);
  });

  it("--dry-run writes nothing and shows the diff", async () => {
    const { repo, paths, store } = await storeWith([{ id: "a", rule: rule("a") }]);
    const r = promoteRecipe(paths, { dryRun: true });
    expect(r.wrote).toBe(false);
    expect(r.changes.map((c) => c.path)).toEqual([".codeplumb/recipe.json", RECIPE_LOCK_PATH]);
    expect(() => read(repo.dir, ".codeplumb/recipe.json")).toThrow();
    const diff = lineDiff(".codeplumb/recipe.json", null, r.changes[0]?.after ?? "");
    expect(diff[0]).toBe("--- /dev/null");
    expect(diff.some((l) => l.startsWith('+  "version"'))).toBe(true);
    expect(store.db.prepare("SELECT promoted FROM recipe_rules").get()).toEqual({ promoted: 0 });
    store.close();
  });

  it("an approved update replaces the body and raises the revision by 1; unlisted rules stay approved", async () => {
    const { repo, paths, store } = await storeWith([{ id: "a", rule: rule("a") }], {
      ".codeplumb/recipe.json": recipeText([rule("a", "new Hono()"), rule("c", "new Hono()")]),
    });
    await adoptRecipe(paths, {}, fakeGraph);
    const first = parseRecipeLock(read(repo.dir, RECIPE_LOCK_PATH)).lock;
    expect(first?.rules.a?.revision).toBe(1);
    const r = promoteRecipe(paths);
    expect(r.updated).toEqual(["a"]);
    const lock = parseRecipeLock(read(repo.dir, RECIPE_LOCK_PATH)).lock;
    expect(lock?.rules.a?.revision).toBe(2);
    expect(lock?.rules.a?.origin).toBe("model");
    expect(Object.keys(lock?.rules ?? {})).toEqual(["a", "c"]);
    const loaded = loadRecipe(repo.dir, { layer: "working" });
    expect(loaded.recipe?.rules.map((x) => x.id)).toEqual(["a", "c"]);
    expect(loaded.recipe?.rules[0]?.rule).toEqual({ pattern: "new Hono($$$A)" });
    store.close();
  });

  it("conflicting shell values stop with an error naming both rules and write nothing", async () => {
    const { repo, paths, store } = await storeWith([
      { id: "a", rule: rule("a"), shell: { version: 1, helpers: [], passthrough: ["With"] } },
      { id: "b", rule: rule("b"), shell: { version: 1, helpers: [], passthrough: ["Use"] } },
    ]);
    const r = promoteRecipe(paths);
    expect(r.wrote).toBe(false);
    expect(r.errors[0]).toMatch(/passthrough.*rule b.*rule a/);
    expect(() => read(repo.dir, ".codeplumb/recipe.json")).toThrow();
    expect(() => read(repo.dir, RECIPE_LOCK_PATH)).toThrow();
    expect(store.db.prepare("SELECT COUNT(*) AS n FROM recipe_rules WHERE promoted = 1").get()).toEqual({
      n: 0,
    });
    store.close();
  });

  it("promotes a rule whose shell lists helpers when no recipe file exists", async () => {
    const helper = "resolve-names";
    const { repo, paths, store } = await storeWith([
      { id: "a", rule: rule("a"), shell: { version: 1, helpers: [helper] } },
    ]);
    const r = promoteRecipe(paths);
    expect(r.errors).toEqual([]);
    expect(r.wrote).toBe(true);
    expect(JSON.parse(read(repo.dir, ".codeplumb/recipe.json")).helpers).toEqual([helper]);
    store.close();
  });

  it("unions the helpers of two rules with different helper lists", async () => {
    const h1 = "resolve-names";
    const h2 = "const-strings";
    const { repo, paths, store } = await storeWith([
      { id: "a", rule: rule("a"), shell: { version: 1, helpers: [h2] } },
      { id: "b", rule: rule("b", "new Hono()"), shell: { version: 1, helpers: [h1, h2] } },
    ]);
    const r = promoteRecipe(paths);
    expect(r.errors).toEqual([]);
    expect(JSON.parse(read(repo.dir, ".codeplumb/recipe.json")).helpers).toEqual([h2, h1]);
    store.close();
  });

  it("still errors on a real scalar conflict while helpers differ", async () => {
    const { repo, paths, store } = await storeWith([
      { id: "a", rule: rule("a"), shell: { version: 1, helpers: ["resolve-names"], mode: "x" } },
      { id: "b", rule: rule("b"), shell: { version: 1, helpers: ["const-strings"], mode: "y" } },
    ]);
    const r = promoteRecipe(paths);
    expect(r.wrote).toBe(false);
    expect(r.errors[0]).toMatch(/mode.*rule b.*rule a/);
    expect(() => read(repo.dir, ".codeplumb/recipe.json")).toThrow();
    store.close();
  });

  it("writes the shapes dismissed before there was a lock, and no other key", async () => {
    const { repo, paths, store } = await storeWith([
      { id: "a", rule: rule("a"), shell: { version: 1, helpers: [] } },
    ]);
    store.setMeta(dismissedMetaKey(store.repo()), JSON.stringify(["beef", "ws:repo:app", "abcd"]));
    promoteRecipe(paths);
    expect(parseRecipeLock(read(repo.dir, RECIPE_LOCK_PATH)).lock?.dismissed).toEqual(["abcd", "beef"]);
    store.close();
  });

  it("keeps the lock's dismissed list and unions the shells", async () => {
    const { repo, paths, store } = await storeWith(
      [{ id: "a", rule: rule("a"), shell: { version: 1, helpers: [], passthrough: ["With"] } }],
      { ".codeplumb/recipe.json": recipeText([rule("c", "new Hono()")]) },
    );
    await adoptRecipe(paths, {}, fakeGraph);
    const lockPath = join(repo.dir, RECIPE_LOCK_PATH);
    const prev = JSON.parse(read(repo.dir, RECIPE_LOCK_PATH));
    writeFileSync(lockPath, `${JSON.stringify({ ...prev, dismissed: ["abcd"] })}\n`);
    promoteRecipe(paths);
    const lock = parseRecipeLock(read(repo.dir, RECIPE_LOCK_PATH)).lock;
    expect(lock?.dismissed).toEqual(["abcd"]);
    expect(Object.keys(lock?.rules ?? {})).toEqual(["a", "c"]);
    expect(lock?.shell.revision).toBe(2);
    expect(JSON.parse(read(repo.dir, ".codeplumb/recipe.json")).passthrough).toEqual(["With"]);
    store.close();
  });
});

describe("recipe reject", () => {
  it("marks a proposed rule rejected in the store", async () => {
    const { paths, store } = await storeWith([{ id: "p", rule: rule("p"), state: "proposed" }]);
    store.close();
    const r = rejectRule(paths, "p");
    expect(r).toMatchObject({ rejectedInStore: 1, removed: false, errors: [] });
    const again = openStore(paths.dbPath, { overlayPath: paths.overlayPath, repo: paths.repo });
    expect(again.db.prepare("SELECT state FROM recipe_rules").get()).toEqual({ state: "rejected" });
    again.close();
    expect(rejectRule(paths, "p").errors).toHaveLength(1);
  });

  it("removes an approved rule from both files", async () => {
    const { repo, paths, store } = await storeWith([
      { id: "a", rule: rule("a") },
      { id: "b", rule: rule("b", "new Hono()") },
    ]);
    promoteRecipe(paths);
    store.close();
    const r = rejectRule(paths, "a");
    expect(r.removed).toBe(true);
    const recipe = JSON.parse(read(repo.dir, ".codeplumb/recipe.json"));
    expect(recipe.rules.map((x: { id: string }) => x.id)).toEqual(["b"]);
    const lock = parseRecipeLock(read(repo.dir, RECIPE_LOCK_PATH)).lock;
    expect(Object.keys(lock?.rules ?? {})).toEqual(["b"]);
    expect(ids(repo.dir)).toEqual(["b"]);
  });
});
