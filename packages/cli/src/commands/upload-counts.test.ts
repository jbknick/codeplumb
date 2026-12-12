import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildCiCounts, type Rules, RulesSchema } from "@codeplumb/core";
import { describe, expect, it } from "vitest";
import { ciCountsFromReport } from "./upload-counts.js";

const here = dirname(fileURLToPath(import.meta.url));
const SAMPLE = JSON.parse(readFileSync(join(here, "testdata/check-report.json"), "utf8")) as Record<
  string,
  unknown
>;
const MONTH = "2026-12";

const rules: Rules = RulesSchema.parse({
  version: 2,
  groups: [
    { id: "orders", name: "Orders", selectors: [{ type: "glob", glob: "src/orders/**" }], mayUse: [] },
    {
      id: "catalog",
      name: "Catalog",
      selectors: [{ type: "glob", glob: "src/catalog/**" }],
      mayUse: ["orders"],
    },
  ],
  checks: { crossings: "block" },
});

const rowsOf = (r: ReturnType<typeof ciCountsFromReport>) => {
  if (!("counts" in r)) throw new Error(`no counts: ${r.reason}`);
  return r.counts.rows;
};

describe("ciCountsFromReport", () => {
  it("maps blocking, warning and waived findings to blocked, caught and waived", () => {
    const rows = rowsOf(ciCountsFromReport(SAMPLE, rules, MONTH));
    const has = (check: string, event: string) => rows.some((r) => r.check === check && r.event === event);
    expect(rows.find((r) => r.check === "crossings" && r.event === "blocked")?.count).toBe(1);
    expect(has("duplicates", "caught")).toBe(true);
    expect(rows.find((r) => r.check === "suppressions" && r.event === "waived")?.count).toBe(1);
    expect(has("crossings", "caught")).toBe(true); // the always-present zero row
  });

  it("takes the group from the rules at the base, and null outside every group", () => {
    const rows = rowsOf(ciCountsFromReport(SAMPLE, rules, MONTH));
    expect(rows.find((r) => r.check === "crossings" && r.event === "blocked")?.group).toBe("orders");
    expect(
      rows.find((r) => r.check === "duplicates" && r.event === "caught" && r.group === "catalog")?.count,
    ).toBe(1);
    expect(
      rows.find((r) => r.check === "duplicates" && r.event === "caught" && r.group === null)?.count,
    ).toBe(1);
    expect(rows.find((r) => r.check === "suppressions" && r.event === "waived")?.group).toBe("orders");
  });

  it("takes the existing counts from existingBy, and none when it is absent", () => {
    const rows = rowsOf(ciCountsFromReport(SAMPLE, rules, MONTH));
    expect(rows.filter((r) => r.event === "existing")).toEqual([
      { check: "cycles", group: null, event: "existing", count: 2 },
      { check: "duplicates", group: null, event: "existing", count: 1 },
    ]);
    const { existingBy: _drop, ...without } = SAMPLE;
    expect(rowsOf(ciCountsFromReport(without, rules, MONTH)).some((r) => r.event === "existing")).toBe(false);
  });

  it("leaves a policy finding out: it is not drift", () => {
    const rows = rowsOf(ciCountsFromReport(SAMPLE, rules, MONTH));
    expect(rows.some((r) => r.check === "other")).toBe(false);
    const expected = buildCiCounts({
      month: MONTH,
      findings: [
        { check: "boundary", group: "orders", status: "blocking" },
        { check: "duplicate", group: "catalog", status: "warning" },
        { check: "duplicate", group: null, status: "warning" },
        { check: "suppression", group: "orders", status: "waived" },
      ],
      existing: { cycles: 2, duplicates: 1 },
    });
    expect(ciCountsFromReport(SAMPLE, rules, MONTH)).toEqual({ counts: expected });
  });

  it("answers a reason for a report that failed", () => {
    const failed = { failed: "codeplumb check failed", base: null, policy: null, files: [], findings: [] };
    expect(ciCountsFromReport(failed, rules, MONTH)).toEqual({ reason: "the gate failed" });
  });

  it("answers a reason for what is not a report", () => {
    expect(ciCountsFromReport("not a report", rules, MONTH)).toHaveProperty("reason");
    expect(ciCountsFromReport({ findings: "x" }, rules, MONTH)).toHaveProperty("reason");
    expect(ciCountsFromReport({ findings: [{ check: 1 }] }, rules, MONTH)).toHaveProperty("reason");
    expect(ciCountsFromReport({ findings: [], existingBy: { cycles: -1 } }, rules, MONTH)).toHaveProperty(
      "reason",
    );
  });

  it("copies no path, key, message or note into the counts", () => {
    const text = JSON.stringify(ciCountsFromReport(SAMPLE, rules, MONTH));
    for (const secret of ["invoice.ts", "totalDue", "ts-ignore", "boundary:", "waived until"]) {
      expect(text).not.toContain(secret);
    }
  });
});
