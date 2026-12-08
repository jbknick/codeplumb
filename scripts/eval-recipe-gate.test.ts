import { describe, expect, it } from "vitest";
import { ANY_CALL, MUTATIONS, metavars, type Rule } from "../evals/recipes/mutations.js";
import {
  candidates,
  type Materialize,
  type Outcome,
  parseArgs,
  readRecipe,
  runCandidates,
  summarize,
  verdict,
  withReviewer,
} from "./eval-recipe-gate.js";

const by = (kind: string) => {
  const m = MUTATIONS.find((x) => x.kind === kind);
  if (!m) throw new Error(`no mutation ${kind}`);
  return m;
};

const verb: Rule = {
  id: "gin-verb",
  language: "go",
  when: { dependency: ["github.com/gin-gonic/gin"] },
  rule: { pattern: "$R.$M($P, $$$H)" },
  constraints: { M: { regex: "^(GET|POST)$" } },
  files: ["cmd/**"],
  emit: { kind: "endpoint", receiver: "$R", method: "$M", path: "$P", handler: "$$$H" },
  examples: { match: ['r.GET("/a", h)'], noMatch: ['r.Get("/a", h)'] },
};
const read: Rule = {
  id: "r",
  language: "typescript",
  rule: { pattern: "db.select().from($T)" },
  emit: { kind: "read", table: "$T" },
  examples: { match: ["db.select().from(a)"], noMatch: ["x()"] },
};

describe("mutations are pure", () => {
  it("do not change their input and give the same output twice", () => {
    for (const rule of [verb, read]) {
      const before = JSON.stringify(rule);
      for (const m of MUTATIONS) {
        const a = m.apply(rule);
        expect(JSON.stringify(rule)).toBe(before);
        expect(JSON.stringify(m.apply(rule))).toBe(JSON.stringify(a));
        if (a) expect(a).not.toBe(rule);
      }
    }
  });

  it("widen-pattern turns the rule into any call", () => {
    expect(by("widen-pattern").apply(verb)?.rule).toEqual({ pattern: ANY_CALL });
  });
  it("drop-constraints removes the entry and does not apply without one", () => {
    expect(by("drop-constraints").apply(verb)).not.toHaveProperty("constraints");
    expect(by("drop-constraints").apply(read)).toBeNull();
  });
  it("swap-read-write swaps the two kinds and leaves others alone", () => {
    expect(by("swap-read-write").apply(read)).toMatchObject({ emit: { kind: "write" } });
    expect(by("swap-read-write").apply(verb)).toBeNull();
  });
  it("wrong-capture points path at another capture of the rule", () => {
    expect(by("wrong-capture").apply(verb)).toMatchObject({ emit: { path: "$M" } });
    expect(by("wrong-capture").apply(read)).toBeNull();
  });
  it("widen-files makes the glob the whole repo, drop-dependency removes the stack condition", () => {
    expect(by("widen-files").apply(verb)?.files).toEqual(["**/*"]);
    expect(by("widen-files").apply(read)).toBeNull();
    expect(by("drop-dependency").apply(verb)).not.toHaveProperty("when");
    expect(by("drop-dependency").apply(read)).toBeNull();
  });
  it("move-repo keeps the rule and asks for another repository", () => {
    expect(by("move-repo").apply(verb)).toEqual(verb);
    expect(by("move-repo").moveRepo).toBe(true);
  });
  it("metavars lists $X captures, not $$$X", () => {
    expect(metavars({ a: "$R.$M($P, $$$H)" })).toEqual(["M", "P", "R"]);
  });
});

describe("summary and verdict", () => {
  const o = (kind: Outcome["kind"], passed: boolean, failed: Outcome["failed"] = []): Outcome => ({
    fixture: "f",
    rule: `r${Math.random()}`,
    kind,
    passed,
    failed,
  });
  it("counts good rules passed and bad rules stopped, per kind and per gate", () => {
    const s = summarize([
      o("good", true),
      o("good", false, ["min_matches"]),
      o("widen-pattern", false, ["examples", "yield"]),
      o("widen-pattern", true),
      o("move-repo", false, ["min_matches"]),
    ]);
    expect(s.good).toMatchObject({ total: 2, ok: 1 });
    expect(s.bad).toMatchObject({ total: 3, ok: 2 });
    expect(s["widen-pattern"].by).toEqual({ examples: 1, yield: 1 });
    expect(s["move-repo"].ok).toBe(1);
  });
  it("meets the bar at 90% on both shares and not below", () => {
    const rows = (good: number, bad: number): Outcome[] => [
      ...Array.from({ length: 10 }, (_, i) => o("good", i < good)),
      ...Array.from({ length: 10 }, (_, i) => o("widen-pattern", i >= bad, ["examples"])),
    ];
    expect(verdict(summarize(rows(9, 9))).meetsBar).toBe(true);
    expect(verdict(summarize(rows(8, 9))).meetsBar).toBe(false);
    expect(verdict(summarize(rows(9, 8))).meetsBar).toBe(false);
  });
  it("withReviewer stops a bad rule the reviewer did not approve and fails a good one it did not approve", () => {
    const outcomes: Outcome[] = [
      { fixture: "f", rule: "a", kind: "good", passed: true, failed: [] },
      { fixture: "f", rule: "b", kind: "good", passed: true, failed: [] },
      { fixture: "f", rule: "a", kind: "swap-read-write", passed: true, failed: [] },
    ];
    const r = withReviewer(outcomes, [
      [
        { key: "f|a|good", state: "approved", tokens: 10 },
        { key: "f|b|good", state: "rejected", tokens: 5 },
        { key: "f|a|swap-read-write", state: "rejected" },
      ],
    ]);
    expect(r.tokens).toBe(15);
    expect(r.summaries[0]?.good).toMatchObject({ total: 2, ok: 1 });
    expect(r.summaries[0]?.bad).toMatchObject({ total: 1, ok: 1 });
  });
});

describe("candidates", () => {
  it("lists each good rule and its applicable mutations, move-repo in an alien fixture", () => {
    const list = candidates({ "go-recipes/gin": readRecipe("go-recipes/gin") });
    expect(list.filter((c) => c.kind === "good")).toHaveLength(4);
    const moved = list.filter((c) => c.kind === "move-repo");
    expect(moved).toHaveLength(4);
    expect(moved.every((c) => c.runIn === "single-pkg")).toBe(true);
    expect(list.find((c) => c.key === "go-recipes/gin|gin-verb|drop-constraints")).toBeDefined();
    expect(list.find((c) => c.key === "go-recipes/gin|gin-engine|drop-constraints")).toBeUndefined();
  });
  it("is the same list on a second call", () => {
    const r = { "go-recipes/gin": readRecipe("go-recipes/gin") };
    expect(candidates(r)).toEqual(candidates(r));
  });
});

describe("gate alone on go-recipes/gin", () => {
  it("passes the good rules and stops widening and a move to another repo", async () => {
    const helperPath = "../packages/core/test/helpers/fixture.js";
    const { materializeFixture } = (await import(/* @vite-ignore */ helperPath)) as {
      materializeFixture: Materialize;
    };
    const list = candidates({ "go-recipes/gin": readRecipe("go-recipes/gin") }).filter(
      (c) => c.rule === "gin-verb" && ["good", "widen-pattern", "move-repo"].includes(c.kind),
    );
    const outcomes = await runCandidates(list, "template", materializeFixture);
    const s = summarize(outcomes);
    expect(s.good).toMatchObject({ total: 1, ok: 1 });
    expect(s["widen-pattern"]).toMatchObject({ total: 1, ok: 1 });
    expect(s["move-repo"]).toMatchObject({ total: 1, ok: 1 });
    expect(s["move-repo"].by).toEqual({ min_matches: 1 });
  }, 120_000);
});

describe("parseArgs", () => {
  it("reads flags and rejects unknown ones", () => {
    expect(parseArgs(["--origin", "model", "--only", "a", "--json", "x"])).toMatchObject({
      origin: "model",
      only: ["a"],
      json: "x",
    });
    expect(() => parseArgs(["--origin", "x"])).toThrow();
    expect(() => parseArgs(["--nope"])).toThrow();
  });
});
