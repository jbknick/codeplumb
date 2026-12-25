import { describe, expect, it } from "vitest";
import { changeSetRecords } from "./parts.js";
import { FIELD_SINCE, supports } from "./routes.js";
import { ChangeSetCountsSchema, ChangeSetRecordSchema, DriftCountsSchema, LIMITS } from "./schemas.js";
import { changeSet } from "./testing/samples.js";

/** One below the protocol version that introduced drift counts (`FIELD_SINCE.drift_counts`): an older server. */
const BELOW_COUNTS = 5;

const row = (check: string, group: string | null, event: string, count = 1) => ({
  check,
  group,
  event,
  count,
});
const local = (rows: unknown[] = [row("crossings", null, "caught", 4)]) => ({
  month: "2026-12",
  source: "local",
  install: "0123456789abcdef",
  rows,
});
const ci = (rows: unknown[] = [row("crossings", null, "blocked", 2)]) => ({
  month: "2026-12",
  source: "ci",
  rows,
});
const ok = (v: unknown): boolean => DriftCountsSchema.safeParse(v).success;

describe("drift counts payload", () => {
  it("parses a valid local and a valid ci payload", () => {
    expect(
      ok(
        local([
          row("crossings", null, "caught"),
          row("crossings", "api", "fixed"),
          row("cycles", "a", "stale"),
        ]),
      ),
    ).toBe(true);
    expect(ok(ci([row("cycles", null, "existing"), row("duplicates", "web", "waived", 3)]))).toBe(true);
  });

  it("refuses a local payload without install", () => {
    const { install: _i, ...p } = local();
    expect(ok(p)).toBe(false);
  });
  it("refuses a ci payload with install", () => {
    expect(ok({ ...ci(), install: "0123456789abcdef" })).toBe(false);
  });
  it("refuses a local row with blocked", () => {
    expect(ok(local([row("crossings", null, "blocked")]))).toBe(false);
  });
  it("refuses a ci row with fixed", () => {
    expect(ok(ci([row("crossings", null, "fixed")]))).toBe(false);
  });
  it("refuses month 2026-13", () => {
    expect(ok({ ...local(), month: "2026-13" })).toBe(false);
  });
  it("refuses a group that is not a group id", () => {
    expect(ok(local([row("crossings", "packages/api", "caught")]))).toBe(false);
    expect(ok(local([row("crossings", "Api", "caught")]))).toBe(false);
  });
  it("refuses 501 rows", () => {
    const rows = Array.from({ length: LIMITS.drift_rows + 1 }, (_v, i) =>
      row("crossings", `g${String(i).padStart(4, "0")}`, "caught"),
    );
    expect(ok(local(rows.slice(0, LIMITS.drift_rows)))).toBe(true);
    expect(ok(local(rows))).toBe(false);
  });
  it("refuses a repeated check, group and event", () => {
    expect(ok(local([row("crossings", "a", "caught"), row("crossings", "a", "caught")]))).toBe(false);
  });
  it("refuses unsorted rows", () => {
    expect(ok(local([row("cycles", null, "caught"), row("crossings", null, "caught")]))).toBe(false);
    expect(ok(local([row("crossings", "a", "caught"), row("crossings", null, "caught")]))).toBe(false);
    expect(ok(local([row("crossings", null, "fixed"), row("crossings", null, "caught")]))).toBe(false);
  });
  it("refuses an unknown key on the payload or a row", () => {
    expect(ok({ ...local(), path: "packages/api/src/a.ts" })).toBe(false);
    expect(ok(local([{ ...row("crossings", null, "caught"), path: "a.ts" }]))).toBe(false);
  });
  it("refuses a negative count", () => {
    expect(ok(local([row("crossings", null, "caught", -1)]))).toBe(false);
  });

  it("parses the q record and refuses counts.drift_counts 2", () => {
    expect(ChangeSetRecordSchema.safeParse({ t: "q", ...ci() }).success).toBe(true);
    expect(ChangeSetRecordSchema.safeParse({ t: "q", ...local() }).success).toBe(false);
    expect(ChangeSetCountsSchema.safeParse({ nodes: 0, radius: 0, drift_counts: 1 }).success).toBe(true);
    expect(ChangeSetCountsSchema.safeParse({ nodes: 0, radius: 0, drift_counts: 2 }).success).toBe(false);
  });

  it("changeSetRecords writes q last, after d", () => {
    const drift = ci() as unknown as NonNullable<ReturnType<typeof changeSet>["drift_counts"]>;
    const delta = {
      dup_added: 0,
      dup_removed: 0,
      crossings_added: 0,
      radius_direct: 0,
      radius_potential: 0,
      radius_reachable: 0,
      areas: [],
    };
    const records = changeSetRecords({ ...changeSet(), health_delta: delta, drift_counts: drift });
    expect(records.at(-1)).toEqual({ t: "q", month: "2026-12", source: "ci", rows: drift.rows });
    expect(records.at(-2)?.t).toBe("d");
    expect(records.filter((r) => r.t === "c")[0]).not.toHaveProperty("drift_counts");
    expect(changeSetRecords(changeSet()).some((r) => r.t === "q")).toBe(false);
  });

  it("both FIELD_SINCE keys are 6, the version that introduced drift counts", () => {
    expect(FIELD_SINCE.drift_counts).toBe(BELOW_COUNTS + 1);
    expect(FIELD_SINCE["POST /v1/repos/:repo/counts"]).toBe(BELOW_COUNTS + 1);
  });

  it("supports is false one version below and true at the version", () => {
    expect(supports(BELOW_COUNTS, "drift_counts")).toBe(false);
    expect(supports(BELOW_COUNTS, "POST /v1/repos/:repo/counts")).toBe(false);
    expect(supports(BELOW_COUNTS + 1, "drift_counts")).toBe(true);
  });
});
