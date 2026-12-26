import { describe, expect, it } from "vitest";
import { assertNoSource, UploadRefused } from "./guard.js";
import { decodePart, mainSnapshotRecords, splitIntoParts } from "./parts.js";
import { FIELD_SINCE, supports } from "./routes.js";
import {
  LIMITS,
  MainCountsSchema,
  MainRecordSchema,
  MainSnapshotSchema,
  PartRecordSchema,
  RuleUseIdSchema,
  RuleUseSchema,
} from "./schemas.js";
import { snapshot } from "./testing/samples.js";

/** One below the protocol version that introduced rule-use records (`FIELD_SINCE.rule_uses`): an older server. */
const BELOW = (FIELD_SINCE.rule_uses ?? 1) - 1;

const use = { t: "l", rule: "no-moment", uses: 12, files: 5 } as const;
const many = (n: number) =>
  Array.from({ length: n }, (_, i) => ({ rule: `rule-${String(i).padStart(4, "0")}`, uses: i, files: 1 }));

describe("rule-use records (tag l, since protocol 8)", () => {
  it("is introduced at protocol 8 and limited to 200 records", () => {
    expect(FIELD_SINCE.rule_uses).toBe(8);
    expect(LIMITS.rule_uses).toBe(200);
    expect(supports(BELOW, "rule_uses")).toBe(false);
    expect(supports(8, "rule_uses")).toBe(true);
  });

  it("accepts a valid record, also with zero uses", () => {
    expect(MainRecordSchema.safeParse(use).success).toBe(true);
    expect(PartRecordSchema.safeParse({ ...use, uses: 0, files: 0 }).success).toBe(true);
    expect(RuleUseSchema.safeParse({ rule: "a".repeat(64), uses: 1, files: 1 }).success).toBe(true);
  });

  it("refuses a rule id that is not [a-z0-9-]{1,64}", () => {
    for (const rule of [
      "",
      "a".repeat(65),
      "No-Moment",
      "no_moment",
      "no moment",
      "no.moment",
      "né",
      "a/b",
      "a\n",
    ])
      expect(RuleUseIdSchema.safeParse(rule).success, JSON.stringify(rule)).toBe(false);
    expect(MainRecordSchema.safeParse({ ...use, rule: "No-Moment" }).success).toBe(false);
  });

  it("refuses a negative or fractional number and any other key", () => {
    for (const bad of [
      { uses: -1 },
      { files: -1 },
      { uses: 1.5 },
      { files: "2" },
      { message: "x" },
      { regex: "x" },
    ])
      expect(MainRecordSchema.safeParse({ ...use, ...bad }).success).toBe(false);
    expect(MainRecordSchema.safeParse({ t: "l", rule: "no-moment", uses: 1 }).success).toBe(false);
  });

  it("allows 200 records in a snapshot and refuses 201 and a repeated rule", () => {
    expect(MainSnapshotSchema.safeParse({ ...snapshot(), rule_uses: many(200) }).success).toBe(true);
    expect(MainSnapshotSchema.safeParse({ ...snapshot(), rule_uses: many(201) }).success).toBe(false);
    const once = { rule: "a", uses: 1, files: 1 };
    expect(MainSnapshotSchema.safeParse({ ...snapshot(), rule_uses: [once, once] }).success).toBe(false);
  });

  it("counts them in the begin request, 0 to 200", () => {
    const base = { workspaces: 1, files: 1, symbols: 1, edges: 1, adapter_nodes: 1 };
    expect(MainCountsSchema.safeParse({ ...base, rule_uses: 200 }).success).toBe(true);
    expect(MainCountsSchema.safeParse({ ...base, rule_uses: 201 }).success).toBe(false);
    expect(MainCountsSchema.safeParse({ ...base, rule_uses: -1 }).success).toBe(false);
  });

  it("writes the records sorted by rule id after the endpoints, so a resend is byte-identical", () => {
    const snap = { ...snapshot(), rule_uses: [...many(5)].reverse() };
    const records = mainSnapshotRecords(snap);
    const l = records.filter((r) => r.t === "l");
    expect(l.map((r) => r.rule)).toEqual(many(5).map((r) => r.rule));
    expect(l.map((r) => ({ rule: r.rule, uses: r.uses, files: r.files }))).toEqual(many(5));
    const first = records.findIndex((r) => r.t === "l");
    expect(records.slice(0, first).every((r) => r.t !== "l")).toBe(true);
    const again = mainSnapshotRecords({ ...snap, rule_uses: many(5) });
    expect(splitIntoParts(again, { part_max_records: 2000, part_max_bytes: 1_048_576 })).toEqual(
      splitIntoParts(records, { part_max_records: 2000, part_max_bytes: 1_048_576 }),
    );
    expect(
      decodePart(
        splitIntoParts(records, { part_max_records: 2000, part_max_bytes: 1_048_576 })[0] as Uint8Array,
      ),
    ).toEqual(records);
  });

  it("writes no l record for a snapshot without rule uses", () => {
    expect(mainSnapshotRecords(snapshot()).some((r) => r.t === "l")).toBe(false);
  });
});

describe("rule-use records and the source guard", () => {
  it("passes a record and the snapshot that holds them", () => {
    expect(() => assertNoSource(use)).not.toThrow();
    expect(() => assertNoSource(mainSnapshotRecords({ ...snapshot(), rule_uses: many(3) }))).not.toThrow();
    expect(() => assertNoSource({ kind: "main", counts: { rule_uses: 3 } })).not.toThrow();
  });

  it("refuses a forbidden key on a record", () => {
    for (const key of ["text", "body", "code", "snippet", "content"])
      expect(() => assertNoSource({ ...use, [key]: "x" })).toThrow(UploadRefused);
  });
});
