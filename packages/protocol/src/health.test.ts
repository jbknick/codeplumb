import { gunzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { assertNoSource } from "./guard.js";
import { changeSetRecords, mainSnapshotRecords, splitIntoParts } from "./parts.js";
import {
  ChangeSetRecordSchema,
  ChangeSetSchema,
  HealthDeltaSchema,
  HealthMetricsSchema,
  HealthScopeSchema,
  HealthSnapshotSchema,
  LIMITS,
  MainRecordSchema,
  MainSnapshotSchema,
  UploadStartSchema,
} from "./schemas.js";
import { changeSet, REPO, SHA, snapshot } from "./testing/samples.js";

const metrics = {
  functions: 12,
  dup_groups: 1,
  dup_functions: 2,
  dup_rate: 0.1667,
  cross_out: 3,
  cross_in: 4,
  hubs: 0,
  max_fan_in: 5,
  avg_direct_consumers: 1.25,
};
const scope = { kind: "repo" as const, id: REPO, metrics };
const delta = {
  dup_added: 1,
  dup_removed: 0,
  crossings_added: 2,
  radius_direct: 3,
  radius_potential: 9,
  radius_reachable: 21,
  areas: ["default:apps/web", "default:packages/utils"],
};
const health = { repo: REPO, sha: SHA, committed_at: "2026-01-01T00:00:00Z", scopes: [scope] };

describe("HealthMetricsSchema", () => {
  it("takes a valid sample", () => {
    expect(HealthMetricsSchema.safeParse(metrics).success).toBe(true);
  });
  it("takes nine keys and eleven keys, and refuses a negative or fractional file-size number", () => {
    expect(HealthMetricsSchema.safeParse({ ...metrics, large_files: 2, max_file_lines: 700 }).success).toBe(
      true,
    );
    expect(HealthMetricsSchema.safeParse({ ...metrics, large_files: 0, max_file_lines: 0 }).success).toBe(
      true,
    );
    // One of the pair alone is refused.
    expect(HealthMetricsSchema.safeParse({ ...metrics, large_files: 2 }).success).toBe(false);
    expect(HealthMetricsSchema.safeParse({ ...metrics, max_file_lines: 2 }).success).toBe(false);
    for (const bad of [
      { ...metrics, large_files: -1 },
      { ...metrics, max_file_lines: -1 },
      { ...metrics, large_files: 1.5 },
      { ...metrics, max_file_lines: "700" },
    ]) {
      expect(HealthMetricsSchema.safeParse(bad).success).toBe(false);
    }
  });
  it("rejects a negative number, a fraction in a count, a rate above 1 and an unknown key", () => {
    for (const bad of [
      { ...metrics, functions: -1 },
      { ...metrics, hubs: 1.5 },
      { ...metrics, dup_rate: 1.0001 },
      { ...metrics, dup_rate: -0.1 },
      { ...metrics, avg_direct_consumers: -1 },
      { ...metrics, extra: 1 },
    ]) {
      expect(HealthMetricsSchema.safeParse(bad).success).toBe(false);
    }
    const { hubs: _hubs, ...missing } = metrics;
    expect(HealthMetricsSchema.safeParse(missing).success).toBe(false);
  });
});

describe("HealthScopeSchema and HealthSnapshotSchema", () => {
  it("take valid samples", () => {
    expect(HealthScopeSchema.safeParse(scope).success).toBe(true);
    expect(HealthSnapshotSchema.safeParse(health).success).toBe(true);
  });
  it("reject an unknown kind, an empty id, an id over 1,024 characters and an unknown key", () => {
    for (const bad of [
      { ...scope, kind: "team" },
      { ...scope, id: "" },
      { ...scope, id: "x".repeat(1025) },
      { ...scope, extra: true },
    ]) {
      expect(HealthScopeSchema.safeParse(bad).success).toBe(false);
    }
  });
  it("reject a committed_at with an offset, a fraction or a missing Z, and an unknown key", () => {
    for (const committed_at of [
      "2026-01-01T00:00:00+02:00",
      "2026-01-01T00:00:00.000Z",
      "2026-01-01T00:00:00",
      "2026-01-01 00:00:00Z",
      "2026-13-45T00:00:00Z",
      "2026-02-30T10:00:00Z",
      "2026-01-01T24:00:00Z",
    ]) {
      expect(HealthSnapshotSchema.safeParse({ ...health, committed_at }).success).toBe(false);
    }
    expect(HealthSnapshotSchema.safeParse({ ...health, extra: 1 }).success).toBe(false);
  });
  it("take 5,000 scopes and reject 5,001", () => {
    const many = (n: number) => Array.from({ length: n }, (_, i) => ({ ...scope, id: `g${i}` }));
    expect(HealthSnapshotSchema.safeParse({ ...health, scopes: many(LIMITS.health_scopes) }).success).toBe(
      true,
    );
    expect(
      HealthSnapshotSchema.safeParse({ ...health, scopes: many(LIMITS.health_scopes + 1) }).success,
    ).toBe(false);
  });
});

describe("HealthDeltaSchema", () => {
  it("takes a valid sample and an empty area list", () => {
    expect(HealthDeltaSchema.safeParse(delta).success).toBe(true);
    expect(HealthDeltaSchema.safeParse({ ...delta, areas: [] }).success).toBe(true);
  });
  it("rejects a negative number, a fraction and an unknown key", () => {
    for (const bad of [
      { ...delta, dup_added: -1 },
      { ...delta, radius_direct: 0.5 },
      { ...delta, crossings_added: -3 },
      { ...delta, extra: 1 },
    ]) {
      expect(HealthDeltaSchema.safeParse(bad).success).toBe(false);
    }
  });
  it("takes 500 areas and rejects 501, an unsorted list, a repeat and an empty or long id", () => {
    const areas = (n: number) => Array.from({ length: n }, (_, i) => `g${String(i).padStart(4, "0")}`);
    expect(HealthDeltaSchema.safeParse({ ...delta, areas: areas(LIMITS.health_areas) }).success).toBe(true);
    expect(HealthDeltaSchema.safeParse({ ...delta, areas: areas(LIMITS.health_areas + 1) }).success).toBe(
      false,
    );
    expect(HealthDeltaSchema.safeParse({ ...delta, areas: ["b", "a"] }).success).toBe(false);
    expect(HealthDeltaSchema.safeParse({ ...delta, areas: ["a", "a"] }).success).toBe(false);
    expect(HealthDeltaSchema.safeParse({ ...delta, areas: [""] }).success).toBe(false);
    expect(HealthDeltaSchema.safeParse({ ...delta, areas: ["x".repeat(1025)] }).success).toBe(false);
  });
});

describe("the begin request and the part records", () => {
  it("a main begin request takes committed_at and counts.health_scopes, also as 0, and rejects a bad one", () => {
    const counts = { workspaces: 1, files: 1, symbols: 1, edges: 1, adapter_nodes: 1 };
    const start = { kind: "main", sha: SHA, counts };
    expect(UploadStartSchema.safeParse(start).success).toBe(true);
    for (const health_scopes of [0, 7]) {
      expect(
        UploadStartSchema.safeParse({
          ...start,
          committed_at: "2026-01-01T00:00:00Z",
          counts: { ...counts, health_scopes },
        }).success,
      ).toBe(true);
    }
    for (const bad of [
      { ...start, committed_at: "2026-01-01T00:00:00+01:00" },
      { ...start, counts: { ...counts, health_scopes: -1 } },
      { ...start, counts: { ...counts, health_scopes: LIMITS.health_scopes + 1 } },
    ]) {
      expect(UploadStartSchema.safeParse(bad).success).toBe(false);
    }
  });
  it("a change set begin request takes counts.health_delta of 0 or 1 only", () => {
    const start = { kind: "change_set", counts: { nodes: 1, radius: 1 } };
    for (const health_delta of [0, 1]) {
      expect(
        UploadStartSchema.safeParse({ ...start, counts: { ...start.counts, health_delta } }).success,
      ).toBe(true);
    }
    expect(
      UploadStartSchema.safeParse({ ...start, counts: { ...start.counts, health_delta: 2 } }).success,
    ).toBe(false);
  });
  it("the h and d records take the scope and delta keys with the tag, and nothing else", () => {
    expect(MainRecordSchema.safeParse({ t: "h", ...scope }).success).toBe(true);
    expect(MainRecordSchema.safeParse({ t: "h", ...scope, repo: REPO }).success).toBe(false);
    expect(MainRecordSchema.safeParse({ t: "h", ...scope, sha: SHA }).success).toBe(false);
    expect(ChangeSetRecordSchema.safeParse({ t: "d", ...delta }).success).toBe(true);
    expect(ChangeSetRecordSchema.safeParse({ t: "d", ...delta, extra: 1 }).success).toBe(false);
    // a record belongs to one kind of upload
    expect(MainRecordSchema.safeParse({ t: "d", ...delta }).success).toBe(false);
    expect(ChangeSetRecordSchema.safeParse({ t: "h", ...scope }).success).toBe(false);
  });
  it("MainSnapshotSchema and ChangeSetSchema keep health as an optional in-memory field", () => {
    expect(MainSnapshotSchema.safeParse(snapshot()).success).toBe(true);
    expect(MainSnapshotSchema.safeParse({ ...snapshot(), health }).success).toBe(true);
    expect(
      MainSnapshotSchema.safeParse({ ...snapshot(), health: { ...health, sha: "0".repeat(40) } }).success,
    ).toBe(false);
    expect(
      MainSnapshotSchema.safeParse({ ...snapshot(), health: { ...health, repo: "other/repo" } }).success,
    ).toBe(false);
    expect(ChangeSetSchema.safeParse(changeSet()).success).toBe(true);
    expect(ChangeSetSchema.safeParse({ ...changeSet(), health_delta: delta }).success).toBe(true);
    expect(
      ChangeSetSchema.safeParse({ ...changeSet(), health_delta: { ...delta, dup_added: -1 } }).success,
    ).toBe(false);
  });
});

const lines = (parts: Uint8Array[]): Record<string, unknown>[] =>
  parts.flatMap((p) =>
    gunzipSync(p)
      .toString("utf8")
      .split("\n")
      .filter((l) => l !== "")
      .map((l) => JSON.parse(l) as Record<string, unknown>),
  );
const LIMITS_PART = { part_max_records: 2000, part_max_bytes: 1_048_576 };

describe("the records an upload sends", () => {
  it("main: the h records come last, repo then workspaces then groups, each by id, with the keys in a fixed order", () => {
    const scopes = [
      { kind: "group" as const, id: "default:b", metrics },
      { kind: "workspace" as const, id: "ws:z", metrics },
      { kind: "group" as const, id: "default:a", metrics },
      scope,
      {
        kind: "workspace" as const,
        id: "ws:a",
        metrics: Object.fromEntries(Object.entries(metrics).reverse()) as typeof metrics,
      },
    ];
    const records = mainSnapshotRecords({ ...snapshot(), health: { ...health, scopes } });
    const h = records.filter((r) => r.t === "h");
    expect(records.slice(-5)).toEqual(h);
    expect(h.map((r) => (r.t === "h" ? `${r.kind} ${r.id}` : ""))).toEqual([
      `repo ${REPO}`,
      "workspace ws:a",
      "workspace ws:z",
      "group default:a",
      "group default:b",
    ]);
    const bytes = lines(splitIntoParts(records, LIMITS_PART)).filter((r) => r.t === "h");
    for (const r of bytes) {
      expect(Object.keys(r)).toEqual(["t", "kind", "id", "metrics"]);
      expect(Object.keys(r.metrics as object)).toEqual(Object.keys(metrics));
    }
    for (const r of records) assertNoSource(r);
  });
  it("main: without health there is no h record, exactly as before", () => {
    expect(mainSnapshotRecords(snapshot()).some((r) => r.t === "h")).toBe(false);
  });
  it("change set: one d record last, the c record never carries the delta", () => {
    const records = changeSetRecords({ ...changeSet(), health_delta: delta });
    expect(records.at(-1)).toEqual({ t: "d", ...delta });
    expect(records.filter((r) => r.t === "d")).toHaveLength(1);
    expect(records[0]).not.toHaveProperty("health_delta");
    expect(Object.keys(records.at(-1) as object)).toEqual(["t", ...Object.keys(delta)]);
    expect(changeSetRecords(changeSet()).some((r) => r.t === "d")).toBe(false);
  });
  it("a scope record is cut to the server's part limits like any record", () => {
    const records = mainSnapshotRecords({
      ...snapshot(),
      health: { ...health, scopes: [scope, { ...scope, kind: "group", id: "g" }] },
    });
    const parts = splitIntoParts(records, { part_max_records: 2, part_max_bytes: 1_048_576 });
    expect(parts.length).toBe(Math.ceil(records.length / 2));
  });
});
