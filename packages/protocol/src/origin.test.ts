import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  type BugOriginReport,
  BugOriginReportSchema,
  CandidateSchema,
  canonicalReportJson,
  ORIGIN_ORDER,
  reportHash,
} from "./origin.js";
import { PROTOCOL_VERSION } from "./routes.js";

const DIR = join(import.meta.dirname, "../examples");
const load = (name: string) => JSON.parse(readFileSync(join(DIR, name), "utf8"));
type Cand = BugOriginReport["likely"][number];
/** The examples have these entries, so tests index them without an undefined check. */
type Rep = Omit<BugOriginReport, "likely" | "possible" | "targets"> & {
  likely: Cand[] & { 0: Cand; 1: Cand };
  possible: Cand[] & { 0: Cand; 1: Cand; 2: Cand };
  targets: BugOriginReport["targets"] & { 0: BugOriginReport["targets"][number] };
};
const full = (): Rep => load("bug-origin-report.json");
const noLikely = (): BugOriginReport => load("bug-origin-report-no-likely.json");
const clone = <T>(x: T): T => structuredClone(x);
const ok = (r: unknown) => BugOriginReportSchema.safeParse(r).success;

const candidate = (n: number) => {
  const c = clone(full().likely[0]);
  c.pr = n;
  c.key = `pr:${n}`;
  return c;
};

describe("bug-origin report schema", () => {
  it("the order name and protocol version", () => {
    expect(ORIGIN_ORDER).toBe("blame-history-v1");
    expect(PROTOCOL_VERSION).toBe(5);
  });

  it("both examples parse", () => {
    expect(ok(full())).toBe(true);
    expect(ok(noLikely())).toBe(true);
    expect(full().likely).toHaveLength(2);
    expect(full().possible).toHaveLength(3);
    expect(full().blame.mode).toBe("changed");
  });

  describe("limits", () => {
    const cases: [string, (r: Rep) => void][] = [
      [
        "targets 21",
        (r) => {
          r.targets = Array.from({ length: 21 }, (_, i) => ({
            id: `t${i}`,
            name: "n",
            path: "p",
            line: 1,
          })) as Rep["targets"];
        },
      ],
      [
        "target_files 21",
        (r) => {
          r.target_files = Array.from({ length: 21 }, (_, i) => `f${i}.ts`);
        },
      ],
      [
        "likely 3",
        (r) => {
          r.likely = [candidate(1), candidate(2), candidate(3)];
          r.candidates_total = 8;
        },
      ],
      [
        "possible 29",
        (r) => {
          r.possible = Array.from({ length: 29 }, (_, i) => candidate(1000 + i)) as Rep["possible"];
          r.candidates_total = 40;
        },
      ],
      [
        "via 4",
        (r) => {
          r.likely[0].via = Array.from({ length: 4 }, () => ({ name: "n", path: "p" }));
        },
      ],
      [
        "candidate title 201",
        (r) => {
          r.likely[0].untrusted_title = "x".repeat(201);
        },
      ],
      [
        "fix title 201",
        (r) => {
          r.fix.untrusted_title = "x".repeat(201);
        },
      ],
      [
        "cli_version 65",
        (r) => {
          r.computed.cli_version = "v".repeat(65);
        },
      ],
      [
        "hop 4",
        (r) => {
          r.likely[0].hop = 4;
        },
      ],
      [
        "share above 1",
        (r) => {
          if (r.likely[0].blame) r.likely[0].blame.share = 1.01;
        },
      ],
    ];
    for (const [name, mutate] of cases) {
      it(`rejects ${name}`, () => {
        const r = full();
        mutate(r);
        expect(ok(r)).toBe(false);
      });
    }

    it("accepts each cap exactly", () => {
      const r = full();
      r.targets = Array.from({ length: 20 }, (_, i) => ({
        id: `t${i}`,
        name: "n",
        path: "p",
        line: 1,
      })) as Rep["targets"];
      r.target_files = Array.from({ length: 20 }, (_, i) => `f${i}.ts`);
      r.possible = Array.from({ length: 28 }, (_, i) => candidate(1000 + i)) as Rep["possible"];
      r.candidates_total = 30;
      r.likely[0].via = Array.from({ length: 3 }, () => ({ name: "n", path: "p" }));
      r.likely[0].untrusted_title = "x".repeat(200);
      r.computed.cli_version = "v".repeat(64);
      expect(ok(r)).toBe(true);
    });
  });

  describe("strict objects", () => {
    it("rejects an unknown key at the top level, in fix, in a candidate and in computed", () => {
      const a = full();
      (a as Record<string, unknown>).extra = 1;
      const b = full();
      (b.fix as Record<string, unknown>).extra = 1;
      const c = full();
      (c.likely[0] as Record<string, unknown>).extra = 1;
      const d = full();
      (d.computed as Record<string, unknown>).extra = 1;
      for (const r of [a, b, c, d]) expect(ok(r)).toBe(false);
    });
  });

  describe("refinements", () => {
    it("a pr fix needs pr", () => {
      const r = full();
      r.fix.pr = null;
      expect(ok(r)).toBe(false);
    });
    it("a working fix has no head and no pr", () => {
      const r = full();
      r.fix = { ...r.fix, kind: "working", pr: null, head: null };
      expect(ok(r)).toBe(true);
      expect(ok({ ...r, fix: { ...r.fix, head: "b".repeat(40) } })).toBe(false);
      expect(ok({ ...r, fix: { ...r.fix, pr: 5 } })).toBe(false);
    });
    it("key must match pr, or sha when pr is null", () => {
      const a = full();
      a.likely[0].key = "pr:999";
      expect(ok(a)).toBe(false);
      const b = full();
      b.possible[1].key = `sha:${"0".repeat(40)}`;
      expect(ok(b)).toBe(false);
      const c = full();
      c.likely[0].pr = null;
      expect(ok(c)).toBe(false);
    });
    it("no_likely_reason is set exactly when likely is empty", () => {
      const a = full();
      a.no_likely_reason = "weak_evidence";
      expect(ok(a)).toBe(false);
      const b = noLikely();
      b.no_likely_reason = null;
      expect(ok(b)).toBe(false);
    });
    it("no_likely_reason follows candidates_total", () => {
      const a = noLikely();
      a.no_likely_reason = "no_candidates";
      expect(ok(a)).toBe(false);
      const b = noLikely();
      b.possible = [];
      b.candidates_total = 0;
      expect(ok(b)).toBe(false);
      b.no_likely_reason = "no_candidates";
      expect(ok(b)).toBe(true);
    });
    it("listed candidates do not exceed candidates_total", () => {
      const r = full();
      r.candidates_total = 4;
      expect(ok(r)).toBe(false);
      r.candidates_total = 5;
      expect(ok(r)).toBe(true);
    });
    it("a key does not appear twice across likely and possible", () => {
      const r = full();
      r.possible[0] = clone(r.likely[0]);
      expect(ok(r)).toBe(false);
      const s = full();
      s.possible[1] = clone(s.possible[0]);
      expect(ok(s)).toBe(false);
    });
  });

  describe("key pattern", () => {
    const keyOk = (key: string) => {
      const c = full().likely[0];
      return CandidateSchema.safeParse({ ...c, key, pr: null, sha: key.slice(4) }).success;
    };
    it("rejects pr:0, pr:07, an uppercase sha and a 39-character sha", () => {
      for (const key of ["pr:0", "pr:07", `sha:${"A".repeat(40)}`, `sha:${"a".repeat(39)}`])
        expect(CandidateSchema.safeParse({ ...full().likely[0], key }).success, key).toBe(false);
    });
    it("accepts pr:N and sha:<40 hex>", () => {
      expect(CandidateSchema.safeParse(full().likely[0]).success).toBe(true);
      expect(keyOk(`sha:${"a".repeat(40)}`)).toBe(true);
    });
  });
});

describe("report hash", () => {
  const shuffle = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(shuffle);
    if (v && typeof v === "object")
      return Object.fromEntries(
        Object.entries(v)
          .reverse()
          .map(([k, x]) => [k, shuffle(x)]),
      );
    return v;
  };

  it("is lowercase hex SHA-256", async () => {
    expect(await reportHash(full())).toMatch(/^[0-9a-f]{64}$/);
  });

  it("is pinned for the example", async () => {
    expect(await reportHash(full())).toBe("87b6bab2dfbadc69b0449065dbac6cda332d615881e3a41bdc0259089b2c6b26");
  });

  it("does not depend on key order", async () => {
    const a = full();
    const b = shuffle(a) as BugOriginReport;
    expect(Object.keys(b)).not.toEqual(Object.keys(a));
    expect(canonicalReportJson(b)).toBe(canonicalReportJson(a));
    expect(await reportHash(b)).toBe(await reportHash(a));
  });

  it("canonical form is compact and in schema order", () => {
    const json = canonicalReportJson(full());
    expect(json).not.toMatch(/\n| {2}|": /);
    expect(json.startsWith('{"v":1,"fix":{"kind":"pr","pr":142,"base":')).toBe(true);
    expect(
      json.endsWith('"computed":{"cli_version":"0.9.0","graph":"precise","order":"blame-history-v1"}}'),
    ).toBe(true);
    expect(canonicalReportJson(full())).toBe(json);
  });

  it("changes when any one field changes", async () => {
    const base = await reportHash(full());
    const mutations: ((r: Rep) => void)[] = [
      (r) => {
        r.fix.pr = 143;
      },
      (r) => {
        r.fix.date = "2026-11-21T10:30:00Z";
      },
      (r) => {
        r.targets[0].line = 19;
      },
      (r) => {
        r.truncated = true;
      },
      (r) => {
        r.likely[0].untrusted_title = "Another title";
      },
      (r) => {
        if (r.likely[0].blame) r.likely[0].blame.share = 0.75;
      },
      (r) => {
        r.possible.reverse();
      },
      (r) => {
        r.computed.cli_version = "0.9.1";
      },
      (r) => {
        r.limits.history_skipped = 1;
      },
    ];
    for (const m of mutations) {
      const r = full();
      m(r);
      expect(await reportHash(r)).not.toBe(base);
    }
  });

  it("throws for an invalid report", async () => {
    const r = full();
    r.fix.base = "nope";
    await expect(reportHash(r)).rejects.toThrow();
    expect(() => canonicalReportJson(r)).toThrow();
  });
});
