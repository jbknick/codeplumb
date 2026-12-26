import { describe, expect, it } from "vitest";
import { assertNoSource } from "./guard.js";
import { changeSetRecords, decodePart, mainSnapshotRecords, splitIntoParts } from "./parts.js";
import {
  ChangeSetCountsSchema,
  ChangeSetRecordSchema,
  ChangeSetSchema,
  CrossRepoRequestSchema,
  CrossRepoResponseSchema,
  EndpointRecordSchema,
  EndpointSegmentSchema,
  LIMITS,
  MainCountsSchema,
  MainRecordSchema,
  MainSnapshotSchema,
  PartRecordSchema,
  readCrossRepoMatches,
} from "./schemas.js";
import { changeSet, ids, REPO, snapshot } from "./testing/samples.js";

const record = {
  t: "x" as const,
  side: "serves" as const,
  method: "GET" as const,
  segs: ["api", "users", "{}"],
  file_id: ids.FILE,
  symbol_id: ids.SYM,
};
const { t: _t, ...bare } = record;
const many = <T>(item: T, n: number): T[] => Array.from({ length: n }, () => item);

describe("the endpoint record", () => {
  it("takes a valid record in a main upload and in a change set, with or without a symbol", () => {
    for (const schema of [MainRecordSchema, ChangeSetRecordSchema, PartRecordSchema]) {
      expect(schema.safeParse(record).success).toBe(true);
      expect(schema.safeParse({ ...record, symbol_id: null, side: "calls", method: "*" }).success).toBe(true);
    }
    expect(EndpointRecordSchema.safeParse(bare).success).toBe(true);
  });

  it("refuses a path with no literal segment", () => {
    for (const segs of [["{}"], ["{}", "{}"], []]) {
      expect(EndpointRecordSchema.safeParse({ ...bare, segs }).success).toBe(false);
      expect(MainRecordSchema.safeParse({ ...record, segs }).success).toBe(false);
    }
  });

  it("refuses 33 segments and takes 32; refuses a segment of 101 characters and takes 100", () => {
    const literal = (n: number) => ["a", ...many("{}", n - 1)];
    expect(EndpointRecordSchema.safeParse({ ...bare, segs: literal(32) }).success).toBe(true);
    expect(EndpointRecordSchema.safeParse({ ...bare, segs: literal(33) }).success).toBe(false);
    expect(EndpointRecordSchema.safeParse({ ...bare, segs: ["a".repeat(100)] }).success).toBe(true);
    expect(EndpointRecordSchema.safeParse({ ...bare, segs: ["a".repeat(101)] }).success).toBe(false);
  });

  it("refuses an unknown key, in a record and in the shapes that carry one", () => {
    expect(MainRecordSchema.safeParse({ ...record, body: "x" }).success).toBe(false);
    expect(MainRecordSchema.safeParse({ ...record, host: "api.example.com" }).success).toBe(false);
    expect(ChangeSetRecordSchema.safeParse({ ...record, extra: 1 }).success).toBe(false);
    expect(EndpointRecordSchema.safeParse({ ...bare, query: "a=b" }).success).toBe(false);
  });

  it("refuses a method or side outside the closed sets, a missing field and an empty file id", () => {
    for (const bad of [
      { ...record, method: "get" },
      { ...record, method: "TRACE" },
      { ...record, side: "both" },
      { ...record, file_id: "" },
      { ...record, symbol_id: undefined },
    ]) {
      expect(MainRecordSchema.safeParse(bad).success).toBe(false);
    }
    const { file_id: _f, ...noFile } = record;
    expect(MainRecordSchema.safeParse(noFile).success).toBe(false);
    expect(MainRecordSchema.safeParse({ ...record, file_id: "f".repeat(1025) }).success).toBe(false);
  });

  it("limits a segment to a literal with no separator, query, fragment, brace, space or control character", () => {
    const ok = (s: string) => EndpointSegmentSchema.safeParse(s).success;
    for (const good of [
      "users",
      "{}",
      "v1.2",
      "users:batch",
      "a-b_c~d",
      "%E2%9C%93",
      "caf\u00e9",
      "$metadata",
      "*",
    ])
      expect(ok(good), good).toBe(true);
    for (const bad of [
      "",
      "a/b",
      "/",
      "a\\b",
      "a?b=1",
      "?x",
      "a#b",
      "a b",
      " ",
      "a\tb",
      "a\nb",
      "a\rb",
      "a\u0000b",
      "a\u001fb",
      "a\u007fb",
      "a\u0085b",
      "a\u2028b",
      "a\u2029b",
      "a\u202eb",
      "\uD800",
      "a\uDC00b",
      "\uD800".repeat(100),
      "a\u200bb",
      "{id}",
      "{",
      "}",
      "a{}",
      "{}{}",
      "{ }",
    ])
      expect(ok(bad), JSON.stringify(bad)).toBe(false);
    expect(ok(1 as unknown as string)).toBe(false);
  });

  it("counts them in the upload counts, within the limits for a main upload and for a change set", () => {
    const main = { workspaces: 0, files: 0, symbols: 0, edges: 0, adapter_nodes: 0 };
    expect(LIMITS.endpoint_records).toBe(20_000);
    expect(LIMITS.endpoint_records_change_set).toBe(2_000);
    expect(MainCountsSchema.safeParse(main).success).toBe(true);
    expect(MainCountsSchema.safeParse({ ...main, endpoint_records: 20_000 }).success).toBe(true);
    expect(MainCountsSchema.safeParse({ ...main, endpoint_records: 20_001 }).success).toBe(false);
    expect(MainCountsSchema.safeParse({ ...main, endpoint_records: -1 }).success).toBe(false);
    const cs = { nodes: 0, radius: 0 };
    expect(ChangeSetCountsSchema.safeParse({ ...cs, endpoint_records: 2_000 }).success).toBe(true);
    expect(ChangeSetCountsSchema.safeParse({ ...cs, endpoint_records: 2_001 }).success).toBe(false);
  });

  it("is bounded in the in-memory snapshot and change set, with its own limit (not adapter_nodes)", () => {
    const snap = { ...snapshot(), endpoints: many(bare, 20_000) };
    expect(MainSnapshotSchema.safeParse(snap).success).toBe(true);
    expect(MainSnapshotSchema.safeParse({ ...snap, endpoints: many(bare, 20_001) }).success).toBe(false);
    const cs = { ...changeSet(), endpoints: many(bare, 2_000) };
    expect(ChangeSetSchema.safeParse(cs).success).toBe(true);
    expect(ChangeSetSchema.safeParse({ ...cs, endpoints: many(bare, 2_001) }).success).toBe(false);
  });
});

describe("endpoint records in a part", () => {
  it("are written after the adapter nodes of a main upload, sorted, and read back", () => {
    const later = { ...bare, side: "calls" as const, method: "POST" as const, segs: ["v1", "orders"] };
    const snap = { ...snapshot(), endpoints: [later, bare] };
    const records = mainSnapshotRecords(snap);
    const tags = records.map((r) => r.t);
    expect(tags.slice(-3)).toEqual(["a", "x", "x"]);
    expect(records.slice(-2)).toEqual([
      { t: "x", ...later },
      { t: "x", ...bare },
    ]);
    const parts = splitIntoParts(records, { part_max_records: 2, part_max_bytes: 1_048_576 });
    expect(parts.flatMap((p) => decodePart(p, undefined, "main"))).toEqual(records);
    // a snapshot with none writes what it always wrote
    expect(mainSnapshotRecords(snapshot()).some((r) => r.t === "x")).toBe(false);
  });

  it("follow the collisions of a change set and never ride in the c record", () => {
    const records = changeSetRecords({ ...changeSet(), endpoints: [bare] });
    expect(records.map((r) => r.t)).toEqual(["c", "n", "n", "r", "r", "x"]);
    expect(records[0]).not.toHaveProperty("endpoints");
    expect(splitIntoParts(records, { part_max_records: 100, part_max_bytes: 1_048_576 })).toHaveLength(1);
    expect(changeSetRecords(changeSet()).some((r) => r.t === "x")).toBe(false);
  });

  it("pass the upload guard, and one with a forbidden key does not", () => {
    expect(() => assertNoSource(record)).not.toThrow();
    expect(() =>
      splitIntoParts(mainSnapshotRecords({ ...snapshot(), endpoints: [bare] }), {
        part_max_records: 10,
        part_max_bytes: 1_048_576,
      }),
    ).not.toThrow();
    expect(() => assertNoSource({ ...record, body: "x" })).toThrow();
    expect(() => assertNoSource({ ...record, signature: "x" })).toThrow();
    expect(() => assertNoSource({ ...record, source: "x" })).toThrow();
  });
});

describe("the cross-repo request", () => {
  const key = { side: "serves" as const, method: "GET" as const, segs: ["api", "users", "{}"] };
  const req = (patch: object = {}) => CrossRepoRequestSchema.safeParse({ repo: REPO, keys: [key], ...patch });

  it("takes 1 to 200 keys", () => {
    expect(req().success).toBe(true);
    expect(req({ keys: [] }).success).toBe(false);
    expect(req({ keys: many(key, 200) }).success).toBe(true);
    expect(req({ keys: many(key, 201) }).success).toBe(false);
    expect(LIMITS.cross_repo_keys).toBe(200);
    // the limits for the body of a request and of an answer: a legal worst case fits
    const worst = {
      side: "serves" as const,
      method: "OPTIONS" as const,
      segs: many("\u20ac".repeat(100), 32),
    };
    const body = JSON.stringify({ repo: `${"a".repeat(100)}/${"b".repeat(99)}`, keys: many(worst, 200) });
    expect(CrossRepoRequestSchema.safeParse(JSON.parse(body)).success).toBe(true);
    expect(Buffer.byteLength(body)).toBeLessThanOrEqual(LIMITS.cross_repo_request_bytes);
    const biggest = JSON.stringify({
      repo: `${"a".repeat(100)}/${"b".repeat(100)}`,
      pr: 999_999_999_999_999,
      role: "serves",
      method: "OPTIONS",
      key: 199,
      base_unread: true,
    });
    expect(Buffer.byteLength(biggest) + 1).toBeLessThan(310);
    expect((Buffer.byteLength(biggest) + 1) * LIMITS.cross_repo_matches).toBeLessThan(
      LIMITS.cross_repo_response_bytes,
    );
  });

  it("refuses an unknown key, a repo that is not owner/name, a bad path and a key with a file or symbol", () => {
    expect(req({ extra: 1 }).success).toBe(false);
    expect(req({ keys: [{ ...key, file_id: ids.FILE }] }).success).toBe(false);
    expect(req({ keys: [{ ...key, host: "x.example" }] }).success).toBe(false);
    expect(req({ repo: "no-slash" }).success).toBe(false);
    expect(req({ repo: "a/b/c" }).success).toBe(false);
    expect(req({ keys: [{ ...key, segs: ["{}"] }] }).success).toBe(false);
    expect(req({ keys: [{ ...key, segs: ["a?b=1"] }] }).success).toBe(false);
    expect(req({ keys: [{ ...key, method: "get" }] }).success).toBe(false);
  });
});

describe("the cross-repo response is read tolerantly and trusted for nothing", () => {
  const match = { repo: "acme/storefront", pr: 12, role: "calls", method: "GET", key: 0 };
  const read = (value: unknown, keyCount = 1) =>
    readCrossRepoMatches(CrossRepoResponseSchema.parse(value), keyCount);

  it("keeps a good match, with pr null for main, and drops unknown fields", () => {
    expect(read({ matches: [match, { ...match, pr: null }], extra: true })).toEqual([
      match,
      { ...match, pr: null },
    ]);
    expect(read({ matches: [{ ...match, secret: "x" }] })).toEqual([match]);
  });

  it("reads a malformed matches, or none, as empty", () => {
    for (const value of [{}, { matches: null }, { matches: "x" }, { matches: {} }, { matches: 3 }])
      expect(read(value)).toEqual([]);
    expect(CrossRepoResponseSchema.safeParse({ matches: [] }).success).toBe(true);
  });

  it("drops a match whose repo is not owner/name shaped", () => {
    for (const repo of [
      "storefront",
      "a/b/c",
      "",
      "acme /x",
      "acme/x y",
      `${"a".repeat(200)}/b`,
      5,
      null,
      "\u202eacme/x",
    ]) {
      expect(read({ matches: [{ ...match, repo }] }), String(repo)).toEqual([]);
    }
  });

  it("drops a match whose key is out of range, fractional or not a number", () => {
    expect(read({ matches: [{ ...match, key: 1 }] }, 1)).toEqual([]);
    expect(read({ matches: [{ ...match, key: 1 }] }, 2)).toEqual([{ ...match, key: 1 }]);
    for (const key of [-1, 0.5, 200, 1000, "0", null, Number.NaN])
      expect(read({ matches: [{ ...match, key }] }, 500), String(key)).toEqual([]);
  });

  it("drops a match whose pr is zero, negative, fractional or not a number", () => {
    for (const pr of [0, -1, 1.5, "12", {}, Number.NaN])
      expect(read({ matches: [{ ...match, pr }] })).toEqual([]);
    expect(read({ matches: [{ ...match, pr: undefined }] })).toEqual([]);
  });

  it("drops a match with an unknown role or method, and one bad match does not hide the others", () => {
    expect(
      read({ matches: [{ ...match, role: "both" }, { ...match, method: "TRACE" }, 7, null, match] }),
    ).toEqual([match]);
  });

  it("looks at no more than the first 2,000 matches", () => {
    const wide = many(match, LIMITS.cross_repo_matches + 5);
    expect(read({ matches: wide })).toHaveLength(LIMITS.cross_repo_matches);
  });
});

describe("the base_unread marker", () => {
  const calls = { ...record, side: "calls" as const, base_unread: true as const };

  it("is taken on a calls record, in a main upload, a change set and the bare shape", () => {
    for (const schema of [MainRecordSchema, ChangeSetRecordSchema, PartRecordSchema])
      expect(schema.safeParse(calls).success).toBe(true);
    const { t: _t2, ...bareCalls } = calls;
    expect(EndpointRecordSchema.safeParse(bareCalls).success).toBe(true);
  });

  it("is refused on a serves record, whatever the schema", () => {
    const bad = { ...record, side: "serves" as const, base_unread: true };
    for (const schema of [MainRecordSchema, ChangeSetRecordSchema, PartRecordSchema])
      expect(schema.safeParse(bad).success).toBe(false);
    const { t: _t3, ...bareBad } = bad;
    expect(EndpointRecordSchema.safeParse(bareBad).success).toBe(false);
  });

  it("is refused as false or any other value (absent means read)", () => {
    for (const value of [false, 0, 1, "true", null])
      expect(MainRecordSchema.safeParse({ ...calls, base_unread: value }).success, String(value)).toBe(false);
  });

  it("is written to a part, survives a round trip and passes the upload guard", () => {
    const snap = {
      ...snapshot(),
      endpoints: [{ ...bare, side: "calls" as const, base_unread: true as const }],
    };
    const records = mainSnapshotRecords(snap);
    expect(records.at(-1)).toMatchObject({ t: "x", base_unread: true });
    const parts = splitIntoParts(records, { part_max_records: 100, part_max_bytes: 1_048_576 });
    expect(parts.flatMap((p) => decodePart(p, undefined, "main"))).toEqual(records);
    expect(() => assertNoSource(calls)).not.toThrow();
  });

  it("reads in a match only as true: a non-boolean reads as absent and the match is kept", () => {
    const match = { repo: "acme/storefront", pr: null, role: "calls", method: "GET", key: 0 };
    const read = (extra: object) =>
      readCrossRepoMatches(CrossRepoResponseSchema.parse({ matches: [{ ...match, ...extra }] }), 1);
    expect(read({ base_unread: true })[0]?.base_unread).toBe(true);
    for (const value of [false, "true", 1, null, {}, "yes"]) {
      const [m] = read({ base_unread: value });
      expect(m?.repo, String(value)).toBe("acme/storefront");
      expect(m?.base_unread, String(value)).toBeUndefined();
    }
    expect(read({})[0]?.base_unread).toBeUndefined();
  });
});

describe("the repo of a match is a plain owner/name", () => {
  const match = { pr: null, role: "calls", method: "GET", key: 0 };
  const kept = (repo: string): boolean =>
    readCrossRepoMatches(CrossRepoResponseSchema.parse({ matches: [{ ...match, repo }] }), 1).length === 1;

  it("drops a path, a dot name, a leading dash or dot on the owner, a leading dash on the name and a .git name", () => {
    for (const repo of [
      "../..",
      "./x",
      "../x",
      "..",
      "../",
      "x/..",
      "a/..",
      "a/.",
      "..//x",
      "-rf/x",
      "a/-rf",
      ".github/-rf",
      ".hidden/x",
      "a/b.git",
      "a/X.GIT",
      "a/b.Git",
      "a/.git",
      "a/b/c",
      "a",
      "",
    ])
      expect(kept(repo), repo).toBe(false);
  });

  it("keeps names with dots, dashes and underscores inside, and a name that starts with a dot", () => {
    for (const repo of [
      "acme/web-app",
      "acme/web_app",
      "a.b/c.d",
      "acme/.github",
      "acme/v1.2.3",
      "A-b/c--d",
      "acme/x.gitx",
      "9/1",
    ])
      expect(kept(repo), repo).toBe(true);
  });
});
