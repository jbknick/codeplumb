import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  exitCodeFor,
  globToRegExp,
  kindMeetsBar,
  type Labels,
  labelsSchema,
  parseArgs,
  readRecipe,
  renderSkipped,
  renderSummary,
  repoMeetsBar,
  run,
  scoreRecipe,
} from "./eval-recipes.js";

const labels: Labels = {
  repo: "demo",
  sha: "0".repeat(40),
  labeledBy: "test",
  exclude: ["**/*.test.*"],
  notes: [],
  scope: { reads: ["src/"] },
  endpoints: [
    { method: "GET", path: "/api/items", file: "src/routes.ts" },
    { method: "POST", path: "/api/items/", file: "src/routes.ts" },
  ],
  tables: [{ name: "Item", file: "schema.prisma" }],
  reads: [{ file: "src/a.ts", table: "Item" }],
  writes: [{ file: "src/a.ts", table: "Item" }],
};

const e = (kind: "endpoint" | "table" | "read" | "write", label: string, file: string) => ({
  kind,
  label,
  file,
  line: 1,
});

describe("scoreRecipe", () => {
  it("scores per kind by key, ignores excluded files and entries out of scope", () => {
    const s = scoreRecipe(labels, [
      e("endpoint", "GET /api/items", "src/routes.ts"),
      e("endpoint", "POST /api/items", "src/routes.ts"),
      e("table", "Item", "src/a.ts"),
      e("table", "{runtime}", "src/b.ts"),
      e("read", "Item", "src/a.ts"),
      e("read", "Item", "lib/other.ts"),
      e("read", "Item", "src/a.test.ts"),
    ]);
    expect(s.endpoint.recall).toEqual({ n: 2, d: 2 });
    expect(s.table.precision).toEqual({ n: 1, d: 2 });
    expect(s.table.extra).toEqual(["{runtime}"]);
    expect(s.read.precision).toEqual({ n: 1, d: 1 });
    expect(s.write.missed).toEqual(["src/a.ts|Item"]);
    expect(s.write.recall).toEqual({ n: 0, d: 1 });
    expect(repoMeetsBar(s)).toBe(false);
  });

  it("counts a prediction that is the tail of a label's path as loose recall only", () => {
    const s = scoreRecipe(labels, [e("endpoint", "GET /items", "src/routes.ts")]);
    expect(s.endpoint.recall).toEqual({ n: 0, d: 2 });
    expect(s.endpoint.looseRecall).toEqual({ n: 1, d: 2 });
  });

  it("holds a kind with no label to precision only", () => {
    const none = scoreRecipe({ ...labels, reads: [] }, []);
    expect(kindMeetsBar(none.read)).toBe(true);
    const some = scoreRecipe({ ...labels, reads: [] }, [e("read", "Item", "src/a.ts")]);
    expect(kindMeetsBar(some.read)).toBe(false);
  });
});

describe("globToRegExp", () => {
  it("reads * ** and ?", () => {
    expect(globToRegExp("**/*.test.*").test("src/a/b.test.ts")).toBe(true);
    expect(globToRegExp("**/*.test.*").test("a.test.ts")).toBe(true);
    expect(globToRegExp("src/*.ts").test("src/a/b.ts")).toBe(false);
    expect(globToRegExp("**/mocks/**").test("x/mocks/y/z.ts")).toBe(true);
  });
});

describe("parseArgs", () => {
  it("reads flags and rejects unknown ones", () => {
    expect(parseArgs(["--only", "a", "b", "--runs", "3"])).toMatchObject({ only: ["a", "b"], runs: 3 });
    expect(() => parseArgs(["--x"])).toThrow();
    expect(() => parseArgs(["--runs", "0"])).toThrow();
  });
});

describe("committed label files", () => {
  const dir = join(import.meta.dirname, "../evals/recipes");
  const files = readdirSync(dir).filter((f) => f.endsWith(".labels.json"));
  const repos: { repos: { name: string; sha: string }[] } = JSON.parse(
    readFileSync(join(dir, "repos.json"), "utf8"),
  );
  it.each(files)("%s is valid and matches the pinned repo", (f) => {
    const labels = labelsSchema.parse(JSON.parse(readFileSync(join(dir, f), "utf8")));
    expect(f).toBe(`${labels.repo}.labels.json`);
    expect(repos.repos.find((r) => r.name === labels.repo)?.sha).toBe(labels.sha);
    expect(labels.endpoints.length).toBeGreaterThan(0);
    expect(labels.tables.length).toBeGreaterThan(0);
  });
  it("every repo of repos.json has a label file", () => {
    for (const r of repos.repos) expect(existsSync(join(dir, `${r.name}.labels.json`)), r.name).toBe(true);
  });
  it("every read and write names a labeled table", () => {
    for (const f of files) {
      const l = labelsSchema.parse(JSON.parse(readFileSync(join(dir, f), "utf8")));
      const names = new Set(l.tables.map((t) => t.name));
      for (const a of [...l.reads, ...l.writes]) expect(names.has(a.table), `${f}: ${a.table}`).toBe(true);
    }
  });
});

describe("repositories without a recipe", () => {
  const dir = mkdtempSync(join(tmpdir(), "eval-recipes-"));

  it("a missing recipe file is a skip, named in one line", () => {
    expect(readRecipe(join(dir, "none.recipe.json"))).toBeNull();
    expect(renderSkipped("backend_bm")).toBe(
      "backend_bm: no recipe, not measured (see pnpm eval:recipe-gen)",
    );
  });

  it("a recipe file that exists is read; one that cannot be read is an error naming it", () => {
    const ok = join(dir, "ok.recipe.json");
    writeFileSync(ok, "{}");
    expect(readRecipe(ok)).toBe("{}");
    const bad = join(dir, "bad.recipe.json");
    mkdirSync(bad);
    expect(() => readRecipe(bad)).toThrow(/bad\.recipe\.json: cannot read the recipe file/);
  });

  it("the summary counts measured and not measured, by name in a stable order", () => {
    expect(renderSummary(["b", "a"], ["water-go", "backend_bm"])).toBe(
      "summary: 2 measured (a, b), 2 not measured, no recipe (backend_bm, water-go)",
    );
    expect(renderSummary([], ["x"])).toBe("summary: 0 measured, 1 not measured, no recipe (x)");
  });

  it("the exit code comes from the measured repos only; none measured is 1", () => {
    const empty = {
      labeled: 0,
      predicted: 0,
      recall: { n: 0, d: 0 },
      precision: { n: 0, d: 0 },
      extra: [],
      missed: [],
    };
    const good = { endpoint: empty, table: empty, read: empty, write: empty };
    const below = {
      ...good,
      table: { ...empty, labeled: 10, predicted: 10, recall: { n: 5, d: 10 }, precision: { n: 5, d: 10 } },
    };
    expect(exitCodeFor([good, good])).toBe(0);
    expect(exitCodeFor([good, below])).toBe(1);
    expect(exitCodeFor([])).toBe(1);
  });
});

describe("run, with directories and writers passed in", () => {
  const sha = "1".repeat(40);
  const setup = (recipes: Record<string, string>, names = ["alpha", "beta"]) => {
    const root = mkdtempSync(join(tmpdir(), "eval-recipes-run-"));
    const labelsDir = join(root, "labels");
    const recipesDir = join(root, "recipes");
    mkdirSync(labelsDir);
    mkdirSync(recipesDir);
    for (const n of names) writeFileSync(join(labelsDir, `${n}.labels.json`), "{}");
    for (const [n, text] of Object.entries(recipes))
      writeFileSync(join(recipesDir, `${n}.recipe.json`), text);
    const out: string[] = [];
    const err: string[] = [];
    const repos = names.map((name) => ({ name, sha })) as unknown as Parameters<typeof run>[1]["repos"];
    const env = {
      repos,
      labelsDir,
      recipesDir,
      out: (t: string) => out.push(t),
      err: (t: string) => err.push(t),
    };
    return { env, out, err, recipesDir };
  };

  it("--only on a repository with labels and no recipe returns 1 and names it", async () => {
    const t = setup({});
    expect(await run(["--only", "alpha"], t.env)).toBe(1);
    expect(t.err.join("")).toContain("alpha: no recipe at");
    expect(t.out).toEqual([]);
  });

  it("labels and no recipe at all returns 1, names each, and says nothing was measured", async () => {
    const t = setup({});
    expect(await run([], t.env)).toBe(1);
    const text = t.out.join("");
    expect(text).toContain("alpha: no recipe, not measured (see pnpm eval:recipe-gen)");
    expect(text).toContain("beta: no recipe, not measured (see pnpm eval:recipe-gen)");
    expect(text).toContain("summary: 0 measured, 2 not measured, no recipe (alpha, beta)");
    expect(text).toContain("nothing was measured");
  });

  it("a skipped repository beside an unreadable recipe file returns 1 naming the file", async () => {
    const t = setup({});
    mkdirSync(join(t.recipesDir, "beta.recipe.json"));
    expect(await run([], t.env)).toBe(1);
    expect(t.err.join("")).toContain("beta.recipe.json: cannot read the recipe file");
  });

  it.each([
    ["invalid JSON", "{not json", /not JSON/],
    ["an empty file", "", /not JSON/],
    ["a schema failure", '{"version":"nope"}', /ignored/],
  ])("%s in a recipe file returns 1 naming the file", async (_n, text, msg) => {
    const t = setup({ beta: text });
    expect(await run([], t.env)).toBe(1);
    const e = t.err.join("");
    expect(e).toContain("beta.recipe.json");
    expect(e).toMatch(msg);
    expect(t.out).toEqual([]);
  });
});
