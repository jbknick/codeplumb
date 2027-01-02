import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  baselineProblem,
  baselineSchema,
  caseReposSchema,
  compare,
  type Dump,
  graphMetrics,
  isPlainName,
  isTestPath,
  markdown,
  normalizeOperation,
  openapiRecall,
  originHit,
  prismaRecall,
  type RepoResult,
  routeFileRecall,
  type Summary,
  score,
} from "./eval-case-study-score.js";
import { repoRoot } from "./eval-lib.js";

const dump: Dump = {
  files: [
    { id: "f:a", path: "app/api/a/route.ts" },
    { id: "f:b", path: "app/api/b/route.ts" },
    { id: "f:c", path: "src/lib.ts" },
  ],
  adapterNodes: [
    { id: "ep:1", kind: "endpoint", label: "GET /a", fileId: "f:a" },
    { id: "ep:2", kind: "endpoint", label: "POST /a", fileId: "f:a" },
    { id: "ep:3", kind: "endpoint", label: "GET /c", fileId: "f:c" },
    { id: "table:user", kind: "table" },
    { id: "route:/", kind: "route" },
  ],
  edges: [
    { src: "ep:1", dst: "sym:h1", kind: "handles" },
    { src: "sym:h1", dst: "sym:svc", kind: "calls" },
    { src: "sym:svc", dst: "table:user", kind: "reads" },
    { src: "ep:2", dst: "sym:h2", kind: "handles" },
    // An import is not a path a trace follows.
    { src: "sym:h2", dst: "sym:svc", kind: "imports" },
  ],
};

const base: RepoResult = {
  name: "x",
  role: "study",
  files: 1000,
  coldIndexMs: 10_000,
  peakRssMb: 900,
  parseErrors: 0,
  precise: { ts: "ok" },
  outOfBox: null,
  withRecipe: graphMetrics(dump),
  recipeRules: { total: 3, stale: 0 },
  recall: {},
  fixes: [],
  hookMs: { first: 300, later: 280 },
  duplicates: null,
  errors: [],
};

const fix = {
  sha: "a".repeat(40),
  reviewMs: 100,
  risk: 10,
  testsSelected: 2,
  testsTotal: 100,
  testCommand: "pnpm vitest run a",
  touchedTestsSelected: 1,
  originTop: "pr:1",
  originHit: null,
};

const run = (r: RepoResult, label = "l"): Summary => ({
  label,
  cli: "cli.js",
  cliVersion: "0",
  machine: "m",
  repos: [{ ...r, scores: score(r) }],
});

describe("case-study scoring", () => {
  it("accepts the committed repos file, and every study repo with a recipe has its file", () => {
    const raw = JSON.parse(readFileSync(join(repoRoot, "evals/case-studies/repos.json"), "utf8"));
    const { repos } = caseReposSchema.parse(raw);
    expect(repos.filter((r) => r.role === "held-out").length).toBeGreaterThanOrEqual(3);
    for (const r of repos.filter((x) => x.role === "held-out"))
      expect(() =>
        readFileSync(join(repoRoot, `evals/case-studies/recipes/${r.name}.recipe.json`)),
      ).toThrow();
  });

  it("counts handlers and the endpoints that reach a table along trace edges only", () => {
    expect(graphMetrics(dump)).toEqual({
      endpoints: 3,
      endpointsWithHandler: 2,
      endpointsReachingTable: 1,
      tables: 1,
      routes: 1,
    });
  });

  it("matches operations across parameter styles and mount prefixes", () => {
    expect(normalizeOperation("get /users/:id/")).toBe("GET /users/{}");
    expect(normalizeOperation("GET /users/[id]")).toBe(normalizeOperation("GET /users/{userId}"));
    const spec = { paths: { "/users/{id}": { get: {}, delete: {}, parameters: [] }, "/ping": { get: {} } } };
    expect(openapiRecall(spec, ["GET /api/users/:id", "GET /xping"])).toEqual({ found: 1, expected: 3 });
  });

  it("measures route files and Prisma models", () => {
    expect(routeFileRecall(dump, "(^|/)app/.*/route\\.ts$")).toEqual({ found: 1, expected: 2 });
    expect(prismaRecall(["model A {\n}\nmodel B {\n}\nenum C {\n}"], 5)).toEqual({ found: 2, expected: 2 });
  });

  it("knows test paths and labeled origin leads", () => {
    expect(["src/a.test.ts", "pkg/__tests__/a.ts", "x/test_a.py", "a_test.go"].every(isTestPath)).toBe(true);
    expect(isTestPath("src/contest.ts")).toBe(false);
    expect(isTestPath("tests/tinybird.mock.ts")).toBe(false);
    expect(isTestPath("tests/__mocks__/db.ts")).toBe(false);
    expect(isTestPath("tests/fixtures/data.ts")).toBe(false);
    expect(isTestPath("tests/test-helper.ts")).toBe(false);
    expect(originHit(["pr:12"], { key: "pr:12", sha: "abc" })).toBe(true);
    expect(originHit(["abcd"], { key: "commit:abcdef", sha: "abcdef" })).toBe(true);
    expect(originHit(["ffff"], undefined)).toBe(false);
  });

  it("scores from numbers: unmeasured recall is a 3, a missing indexer costs a point", () => {
    expect(score(base).precision).toBe(3);
    expect(score({ ...base, recall: { routes: { found: 99, expected: 100 } } }).precision).toBe(5);
    expect(
      score({
        ...base,
        recall: { routes: { found: 99, expected: 100 } },
        precise: { ts: "ok", python: "missing" },
      }).precision,
    ).toBe(4);
  });

  it("scores vertical completeness with and without a recipe", () => {
    const s = score({ ...base, outOfBox: { ...graphMetrics(dump), endpoints: 0 } });
    expect(s.verticalOutOfBox).toBe(1);
    // handler 2/3 * 0.4 + reach 1/3 * 0.6 = 0.47
    expect(s.vertical).toBe(2);
  });

  it("scores speed and a selection that misses the tests the fix changed", () => {
    expect(score(base).speed).toBe(5);
    expect(score({ ...base, hookMs: { first: 1700, later: 300 } }).speed).toBe(2);
    expect(score({ ...base, coldIndexMs: null }).speed).toBe(1);
    expect(score({ ...base, fixes: [fix] }).actionability).toBe(5);
    expect(score({ ...base, fixes: [{ ...fix, touchedTestsSelected: 0.5 }] }).actionability).toBe(2);
    expect(score({ ...base, fixes: [{ ...fix, originHit: false }] }).actionability).toBe(4);
  });

  it("reports what regressed between two runs", () => {
    const worse = {
      ...base,
      coldIndexMs: 14_000,
      withRecipe: { ...graphMetrics(dump), endpointsWithHandler: 1 },
    };
    expect(compare(run(base), run(worse)).regressions.map((x) => x.metric)).toEqual([
      "withRecipe.endpointsWithHandler",
      "coldIndexMs",
    ]);
    expect(compare(run(base), run(base)).regressions).toEqual([]);
    expect(markdown(run(base))).toContain("| x | study | 1000 | 10.0 s | 900 MB | - | 2/3 | 1/3 | 300 ms |");
  });

  it("does not score a failed recipe on the no-recipe graph", () => {
    const none: RepoResult = { ...base, outOfBox: graphMetrics(dump), withRecipe: null, recipe: "none" };
    const failed: RepoResult = { ...none, recipe: "failed", fixes: [fix] };
    expect(score(none).vertical).toBe(2);
    expect(score(failed)).toMatchObject({ precision: null, vertical: null, actionability: null });
    expect(score(failed).verticalOutOfBox).toBe(2);
    // A run saved before `recipe` existed says so in its errors only.
    const saved = { ...none, recipe: undefined, errors: ["recipe: adopt: gate"] };
    expect(score(saved).vertical).toBeNull();

    const adopted: RepoResult = { ...none, withRecipe: graphMetrics(dump), recipe: "adopted", fixes: [fix] };
    expect(compare(run(adopted), run(failed)).regressions).toContainEqual({
      repo: "x",
      metric: "score.vertical",
      before: 2,
      after: null,
    });
    const other = compare(run(failed), run(adopted));
    expect(other.regressions).toEqual([]);
    expect(other.skipped.map((x) => x.metric)).toEqual([
      "score.precision",
      "score.vertical",
      "score.actionability",
    ]);
  });

  it("keeps a failed call and a failed hook unmeasured", () => {
    const failed = { ...fix, reviewMs: null, testsSelected: null, testsTotal: null, originHit: null };
    expect(score({ ...base, fixes: [failed] }).actionability).toBeNull();
    expect(score(base).actionability).toBeNull();
    expect(score({ ...base, hookMs: null }).speed).toBeNull();
    const before = { ...base, fixes: [{ ...fix, originHit: true }] };
    const got = compare(run(before), run({ ...base, hookMs: null, fixes: [failed] }));
    expect(got.regressions.map((x) => [x.metric, x.after])).toEqual([
      ["score.speed", null],
      ["score.actionability", null],
      ["fix aaaaaaaaa.review", null],
      ["fix aaaaaaaaa.tests", null],
      ["fix aaaaaaaaa.origin", null],
    ]);
    expect(markdown(run({ ...base, hookMs: null }))).toContain("| 2 | 1 | - | - |");
  });

  it("refuses a baseline it cannot compare with, and lists repos the baseline lacks", () => {
    const baseline = baselineSchema.parse(run(base, "old"));
    expect(baselineProblem(baseline, "new", ["x", "y"])).toBeNull();
    expect(baselineProblem(baseline, "old", ["x"])).toContain("own label");
    expect(baselineProblem(baseline, "new", ["y"])).toContain("none of the repos");
    expect(baselineSchema.safeParse({ label: "old" }).success).toBe(false);
    expect(compare(run(base), run({ ...base, name: "y" })).notInBaseline).toEqual(["y"]);
  });

  it("keeps labels and repo names inside the output folder", () => {
    expect(["v0.24.1", "pr747", ".hidden"].every(isPlainName)).toBe(true);
    expect([".", "..", "", "a/b", "../a", "a\\b"].some(isPlainName)).toBe(false);
    const repo = { url: "https://x", sha: "a".repeat(40), lang: ["ts"], stack: ["x"], role: "study" };
    expect(caseReposSchema.safeParse({ repos: [{ ...repo, name: "..", fixes: [] }] }).success).toBe(false);
  });
});
