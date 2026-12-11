import { DriftCountsSchema } from "@codeplumb/protocol";
import { describe, expect, it } from "vitest";
import { buildCiCounts } from "./ci.js";
import { serializeDriftCounts } from "./serialize.js";

const find = (p: ReturnType<typeof buildCiCounts>, check: string, group: string | null, event: string) =>
  p.rows.find((r) => r.check === check && r.group === group && r.event === event)?.count;

describe("buildCiCounts", () => {
  it("maps blocking to blocked, warning to caught and waived to waived", () => {
    const p = buildCiCounts({
      month: "2026-12",
      findings: [
        { check: "crossings", group: "api", status: "blocking" },
        { check: "crossings", group: "api", status: "blocking" },
        { check: "boundary", group: "api", status: "warning" },
        { check: "duplicates", group: null, status: "waived" },
        { check: "eslint-thing", group: null, status: "warning" },
      ],
      existing: {},
    });
    expect(find(p, "crossings", "api", "blocked")).toBe(2);
    expect(find(p, "crossings", "api", "caught")).toBe(1);
    expect(find(p, "duplicates", null, "waived")).toBe(1);
    expect(find(p, "other", null, "caught")).toBe(1);
    expect(DriftCountsSchema.safeParse(p).success).toBe(true);
  });

  it("writes one existing row with group null for each existing count above 0", () => {
    const p = buildCiCounts({ month: "2026-12", findings: [], existing: { cycles: 3, duplicates: 0 } });
    expect(find(p, "cycles", null, "existing")).toBe(3);
    expect(p.rows.some((r) => r.check === "duplicates" && r.event === "existing")).toBe(false);
  });

  it("always has the four zero caught rows with group null", () => {
    const p = buildCiCounts({ month: "2026-12", findings: [], existing: {} });
    expect(p.rows).toEqual(
      ["crossings", "cycles", "duplicates", "suppressions"].map((check) => ({
        check,
        group: null,
        event: "caught",
        count: 0,
      })),
    );
  });

  it("has no install and source ci, and an untrusted group text is not sent", () => {
    const p = buildCiCounts({
      month: "2026-12",
      findings: [{ check: "crossings", group: "../../etc/passwd", status: "blocking" }],
      existing: {},
    });
    expect(p.source).toBe("ci");
    expect("install" in p).toBe(false);
    expect(serializeDriftCounts(p)).not.toContain("passwd");
    expect(find(p, "crossings", null, "blocked")).toBe(1);
  });
});
