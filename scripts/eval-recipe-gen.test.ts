import { describe, expect, it } from "vitest";
import {
  addFrac,
  agreement,
  CAPS,
  costOf,
  type LifecycleRun,
  lifecycleSchema,
  type Measured,
  parseArgs,
  probeRecall,
  renderMeasured,
  totals,
} from "./eval-recipe-gen.js";
import type { Labels } from "./eval-recipes.js";
import { scoreRecipe } from "./eval-recipes.js";

const labels: Labels = {
  repo: "demo",
  sha: "0".repeat(40),
  labeledBy: "test",
  exclude: [],
  notes: [],
  endpoints: [
    { method: "GET", path: "/a", file: "src/a.ts" },
    { method: "GET", path: "/b", file: "src/b.ts" },
  ],
  tables: [{ name: "T", file: "schema.sql" }],
  reads: [{ file: "src/a.ts", table: "T" }],
  writes: [],
};

describe("probeRecall", () => {
  it("counts a labeled site met when its file holds a probe site", () => {
    const p = probeRecall(labels, [
      { file: "src/a.ts", probe: "http-call" },
      { file: "schema.sql", probe: "schema-block" },
    ]);
    expect(p.endpoint).toEqual({ n: 1, d: 2 });
    expect(p.table).toEqual({ n: 1, d: 1 });
    expect(p.read).toEqual({ n: 1, d: 1 });
    expect(p.write).toEqual({ n: 0, d: 0 });
  });
});

const measured = (hit: boolean): Measured => ({
  score: scoreRecipe(labels, hit ? [{ kind: "endpoint", label: "GET /a", file: "src/a.ts", line: 1 }] : []),
  probe: probeRecall(labels, []),
  rules: [],
  dropped: [],
  probeSites: 0,
});

describe("totals", () => {
  it("leaves leaked repos out of recall and precision but not out of probe recall", () => {
    const t = totals({ demo: measured(true), "react-tanstarter": measured(true) }, ["react-tanstarter"]);
    expect(t.recall.endpoint).toEqual({ n: 1, d: 2 });
    expect(t.precision.endpoint).toEqual({ n: 1, d: 1 });
    expect(t.probe.endpoint).toEqual({ n: 0, d: 4 });
    expect(addFrac({ n: 1, d: 2 }, { n: 1, d: 3 })).toEqual({ n: 2, d: 5 });
  });
  it("tags leaked and blind repos in the report", () => {
    expect(renderMeasured("react-tanstarter", measured(true))).toContain("leaked");
    expect(renderMeasured("lms-server", measured(true))).toContain("blind labels");
    expect(renderMeasured("formbricks", measured(true))).toContain("M9 caveat");
  });
});

const run = (keys: string[], workItems = 1, tokens = 10): LifecycleRun => ({
  score: scoreRecipe(labels, []),
  rules: [],
  keys,
  workItems,
  modelCalls: 1,
  tokens,
  attempts: 1,
});

describe("lifecycle numbers", () => {
  it("agreement is the least overlap of any two runs", () => {
    expect(agreement([run(["a", "b"])])).toEqual({ n: 1, d: 1 });
    expect(agreement([run(["a", "b"]), run(["a", "b"]), run(["a"])])).toEqual({ n: 1, d: 2 });
    expect(agreement([run([]), run([])])).toEqual({ n: 1, d: 1 });
  });
  it("cost is checked against the caps", () => {
    expect(costOf([run([], 100, 1000), run([], 50, 1000)]).withinCaps).toBe(true);
    expect(costOf([run([], 100), run([], 51)]).withinCaps).toBe(false);
    expect(costOf([run([], 1, CAPS.tokens + 1)]).withinCaps).toBe(false);
  });
  it("the lifecycle file takes up to 3 runs per repo and nothing else", () => {
    const ok = {
      demo: { runs: [{ recipe: "r.json", workItems: 1, modelCalls: 2, tokens: 3, attempts: 4 }] },
    };
    expect(lifecycleSchema.safeParse(ok).success).toBe(true);
    expect(lifecycleSchema.safeParse({ demo: { runs: [] } }).success).toBe(false);
    expect(lifecycleSchema.safeParse({ demo: { runs: [{ recipe: "r" }] } }).success).toBe(false);
  });
});

describe("parseArgs", () => {
  it("reads options and rejects unknown ones", () => {
    expect(parseArgs(["--only", "a", "b", "--run-lifecycle", "2", "--item-cap", "9"])).toMatchObject({
      only: ["a", "b"],
      runLifecycle: 2,
      itemCap: 9,
      tokenCap: 250_000,
    });
    expect(() => parseArgs(["--nope"])).toThrow();
    expect(() => parseArgs(["--run-lifecycle", "x"])).toThrow();
  });
});
