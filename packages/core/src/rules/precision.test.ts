import fs from "node:fs";
import { describe, expect, it } from "vitest";
import { LANG_IDS } from "../lang/index.js";
import { effectiveMode } from "./modes.js";
import { blockNote, blockRefusal, type PrecisionTable, precisionOf, precisionTable } from "./precision.js";
import { emptyRules, type Rules } from "./schema.js";

const low: PrecisionTable = { bar: 0.97, languages: { typescript: 0.9 }, source: "test" };
const rules = (checks: Partial<Rules["checks"]>, groups: Rules["groups"] = []): Rules => ({
  ...emptyRules(),
  version: 2,
  groups,
  checks: { ...emptyRules().checks, ...checks },
});

describe("precision table", () => {
  it("has a row for every language and the 0.97 bar", () => {
    const t = precisionTable();
    expect(t.bar).toBe(0.97);
    for (const id of LANG_IDS) {
      const p = precisionOf(id);
      expect(p, id).toBeGreaterThan(0);
      expect(p, id).toBeLessThanOrEqual(1);
    }
  });

  it("each row equals the worst edge precision of the eval verdicts", () => {
    const text = fs.readFileSync(new URL("../../../../docs/precise-proof.md", import.meta.url), "utf8");
    const verdicts = text.slice(text.indexOf("## Verdicts"), text.indexOf("## Per repo"));
    const worst: Record<string, number> = {};
    for (const m of verdicts.matchAll(
      /^- (ts|js|go|java|python|csharp|rust|clojure)[^\n]*precision ([\d.]+)%/gm,
    )) {
      const lang = m[1] === "ts" || m[1] === "js" ? "typescript" : (m[1] as string);
      const p = Number(m[2]) / 100;
      worst[lang] = Math.min(worst[lang] ?? 1, p);
    }
    for (const id of LANG_IDS) expect(precisionOf(id), id).toBeCloseTo(worst[id] as number, 4);
  });

  it("a block above the bar stays a block", () => {
    expect(blockNote("go")).toBeUndefined();
    expect(effectiveMode(rules({ cycles: "block" }), "cycles", { path: "a/b.go" })).toEqual({
      mode: "block",
    });
  });

  it("a block below the bar is a warning with the note", () => {
    const note = "block not applied: typescript edge precision 0.9 is below 0.97";
    expect(blockNote("typescript", low)).toBe(note);
    expect(effectiveMode(rules({ duplicates: "block" }), "duplicates", { path: "src/a.ts" }, low)).toEqual({
      mode: "warn",
      note,
    });
  });

  it("a language with no row is unknown and below the bar", () => {
    expect(blockNote("zig", low)).toBe("block not applied: zig edge precision unknown is below 0.97");
    expect(effectiveMode(rules({ cycles: "block" }), "cycles", { path: "a/b.zig" }).note).toBe(
      "block not applied: .zig edge precision unknown is below 0.97",
    );
  });

  it("a suppressions block is never downgraded", () => {
    expect(
      effectiveMode(rules({ suppressions: "block" }), "suppressions", { path: "src/a.ts" }, low),
    ).toEqual({
      mode: "block",
    });
  });

  it("a group mode overrides checks.crossings both ways", () => {
    const g = (mode: "warn" | "block") => ({
      id: "ui",
      name: "UI",
      selectors: [],
      mayUse: null,
      source: "manual" as const,
      approved: true,
      mode,
    });
    const at = { path: "a/b.go", groupId: "ui" };
    expect(effectiveMode(rules({ crossings: "warn" }, [g("block")]), "crossings", at).mode).toBe("block");
    expect(effectiveMode(rules({ crossings: "block" }, [g("warn")]), "crossings", at).mode).toBe("warn");
    expect(
      effectiveMode(rules({ crossings: "block" }, [g("warn")]), "crossings", { path: "a/b.go" }).mode,
    ).toBe("block");
  });

  it("blockRefusal refuses only when every language is below the bar", () => {
    const t: PrecisionTable = { bar: 0.97, languages: { typescript: 0.9, go: 0.99 }, source: "test" };
    expect(blockRefusal(["typescript", "zig"], t)).toEqual([
      "block not applied: typescript edge precision 0.9 is below 0.97",
      "block not applied: zig edge precision unknown is below 0.97",
    ]);
    expect(blockRefusal(["typescript", "go"], t)).toBeUndefined();
    expect(blockRefusal([], t)).toBeUndefined();
  });
});
