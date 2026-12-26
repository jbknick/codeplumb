import { describe, expect, it } from "vitest";
import { type CatchEntry, summarize } from "../catchlog/log.js";
import type { ForbidRule } from "./schema.js";
import { existingUses, ruleStats } from "./stats.js";

let n = 0;
const e = (
  event: CatchEntry["event"],
  key: string,
  rule: string | undefined,
  session = "s1",
): CatchEntry => ({
  ts: `2026-12-01T00:00:${String(n++).padStart(2, "0")}Z`,
  session,
  check: "forbid",
  key,
  path: "src/a.tsx",
  event,
  reprompted: true,
  ...(rule === undefined ? {} : { rule }),
});

const log: CatchEntry[] = [
  e("caught", "k1", "r1"),
  e("fixed", "k1", "r1"),
  e("caught", "k2", "r1"), // left open
  e("caught", "k3", "r1"),
  e("stale", "k3", "r1"), // stale
  e("disputed", "k2", "r1"),
  e("caught", "k4", "r2", "s2"),
  e("caught", "k5", undefined), // a built-in check: not a rule
];

describe("ruleStats", () => {
  it("counts fired, fixed, overridden and disputed per rule id, and lists silent rules with zeros", () => {
    expect(ruleStats(log, ["r1", "r2", "quiet"])).toEqual([
      { rule: "quiet", fired: 0, fixed: 0, overridden: 0, disputed: 0 },
      { rule: "r1", fired: 3, fixed: 1, overridden: 2, disputed: 1 },
      { rule: "r2", fired: 1, fixed: 0, overridden: 1, disputed: 0 },
    ]);
  });

  it("lists a rule only the log knows, and no rules at all for an empty log", () => {
    expect(ruleStats(log, []).map((r) => r.rule)).toEqual(["r1", "r2"]);
    expect(ruleStats([], [])).toEqual([]);
  });

  it("a disputed line leaves the catch summary unchanged", () => {
    const without = log.filter((x) => x.event !== "disputed");
    expect(summarize(log)).toEqual(summarize(without));
  });
});

describe("existingUses never throws", () => {
  const rule = { id: "r", files: ["**/*.ts"], regex: "x", message: "m" } as ForbidRule;
  it("gives nothing for no rules without reading any configuration", () => {
    expect(existingUses("/nonexistent/codeplumb-root", [])).toEqual([]);
  });
  it("reports every rule as timed out when the checkout cannot be read", () => {
    expect(existingUses("/nonexistent/codeplumb-root", [rule])).toEqual([
      { rule: "r", uses: 0, files: 0, timedOut: true },
    ]);
  });
});
