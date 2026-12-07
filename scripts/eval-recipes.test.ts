import { describe, expect, it } from "vitest";
import {
  globToRegExp,
  kindMeetsBar,
  type Labels,
  parseArgs,
  repoMeetsBar,
  scoreRecipe,
} from "./eval-recipes.js";

const labels: Labels = {
  repo: "demo",
  sha: "0".repeat(40),
  labelledBy: "test",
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
