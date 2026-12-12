import { type PrecisionTable, type Rules, RulesSchema } from "@codeplumb/core";
import { describe, expect, it } from "vitest";
import type { CrossingFinding, Finding } from "../hooks/findings.js";
import { modeOf } from "./levels.js";

const table: PrecisionTable = { bar: 0.97, languages: { typescript: 0.99, python: 0.5 }, source: "test" };

const rules = (checks: Record<string, string> = {}, groups: Record<string, unknown>[] = []): Rules =>
  RulesSchema.parse({ version: 2, groups, checks }) as Rules;
const group = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  name: id,
  selectors: [{ type: "glob", glob: `src/${id}/**` }],
  mayUse: [],
  ...extra,
});
const crossing = (extra: Partial<CrossingFinding> = {}): CrossingFinding => ({
  kind: "crossing",
  srcName: "a",
  srcPath: "src/a/x.ts",
  srcLine: 1,
  srcGroup: "A",
  srcGroupId: "a",
  dstName: "b",
  dstPath: "src/b/y.ts",
  dstLine: 1,
  dstGroup: "B",
  ...extra,
});
const dup: Finding = {
  kind: "dup",
  name: "f",
  path: "src/x.ts",
  line: 1,
  matches: [],
} as unknown as Finding;
const item = (check: string, path = "src/x.ts") => ({ check, path });

describe("modeOf", () => {
  it("checks.duplicates block gives block", () => {
    expect(modeOf(item("duplicate"), dup, rules({ duplicates: "block" }), table)).toEqual({ mode: "block" });
  });

  it("checks.duplicates warn gives warn", () => {
    expect(modeOf(item("duplicate"), dup, rules({ duplicates: "warn" }), table)).toEqual({ mode: "warn" });
  });

  it("a group's mode block overrides checks.crossings warn", () => {
    const r = rules({ crossings: "warn" }, [group("a", { mode: "block" }), group("b")]);
    expect(modeOf(item("boundary", "src/a/x.ts"), crossing(), r, table).mode).toBe("block");
  });

  it("an overlay group's crossing follows checks.crossings", () => {
    const f = crossing({ srcGroupId: "overlay-only" });
    expect(modeOf(item("boundary", "src/a/x.ts"), f, rules({ crossings: "block" }), table).mode).toBe(
      "block",
    );
    expect(modeOf(item("boundary", "src/a/x.ts"), f, rules({ crossings: "warn" }), table).mode).toBe("warn");
  });

  it("a team crossing is block only when the finding is required", () => {
    const r = rules({ crossings: "warn" });
    expect(modeOf(item("boundary", "src/a/x.ts"), crossing({ team: true }), r, table).mode).toBe("warn");
    expect(
      modeOf(item("boundary", "src/a/x.ts"), crossing({ team: true, required: true }), r, table).mode,
    ).toBe("block");
  });

  it("a language below the bar gives warn and the exact note", () => {
    const r = rules({ duplicates: "block" });
    expect(modeOf(item("duplicate", "src/x.py"), dup, r, table)).toEqual({
      mode: "warn",
      note: "block not applied: python edge precision 0.5 is below 0.97",
    });
  });

  it("a language missing from the table gives the note with unknown", () => {
    const r = rules({ cycles: "block" });
    const m = modeOf(item("cycle", "src/Main.java"), { kind: "cycle", files: ["src/Main.java"] }, r, table);
    expect(m).toEqual({
      mode: "warn",
      note: "block not applied: java edge precision unknown is below 0.97",
    });
  });

  it("undeclared-import is always warn", () => {
    const f = { kind: "import" } as unknown as Finding;
    const r = rules({ cycles: "block", duplicates: "block", suppressions: "block", crossings: "block" });
    expect(modeOf(item("undeclared-import"), f, r, table)).toEqual({ mode: "warn" });
  });
});
