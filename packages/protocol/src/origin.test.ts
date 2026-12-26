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
    expect(PROTOCOL_VERSION).toBe(10);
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
        "target id 501",
        (r) => {
          r.targets[0].id = "x".repeat(501);
        },
      ],
      [
        "target name 201",
        (r) => {
          r.targets[0].name = "x".repeat(201);
        },
      ],
      [
        "target path 501",
        (r) => {
          r.targets[0].path = "x".repeat(501);
        },
      ],
      [
        "target line 0",
        (r) => {
          r.targets[0].line = 0;
        },
      ],
      [
        "target_files entry 501",
        (r) => {
          r.target_files = ["x".repeat(501)];
        },
      ],
      [
        "via name 201",
        (r) => {
          r.likely[0].via[0] = { name: "x".repeat(201), path: "p" };
        },
      ],
      [
        "via path 501",
        (r) => {
          r.likely[0].via[0] = { name: "n", path: "x".repeat(501) };
        },
      ],
      [
        "negative age_days",
        (r) => {
          r.likely[0].age_days = -1;
        },
      ],
      [
        "negative blame lines",
        (r) => {
          if (r.likely[0].blame) r.likely[0].blame.lines = -1;
        },
      ],
      [
        "negative adjacent_lines",
        (r) => {
          if (r.likely[0].blame) r.likely[0].blame.adjacent_lines = -1;
        },
      ],
      [
        "negative hop",
        (r) => {
          r.likely[0].hop = -1;
        },
      ],
      [
        "fractional age_days",
        (r) => {
          r.likely[0].age_days = 1.5;
        },
      ],
      [
        "negative share",
        (r) => {
          if (r.likely[0].blame) r.likely[0].blame.share = -0.01;
        },
      ],
      [
        "negative targets_total",
        (r) => {
          r.targets_total = -1;
        },
      ],
      [
        "negative candidates_total",
        (r) => {
          r.candidates_total = -1;
        },
      ],
      [
        "negative fixed_lines",
        (r) => {
          r.blame.fixed_lines = -1;
        },
      ],
      [
        "negative blamed_lines",
        (r) => {
          r.blame.blamed_lines = -1;
        },
      ],
      [
        "negative context direct",
        (r) => {
          r.context = { direct: -1, potential: 0 };
        },
      ],
      [
        "negative context potential",
        (r) => {
          r.context = { direct: 0, potential: -1 };
        },
      ],
      [
        "negative history_skipped",
        (r) => {
          r.limits.history_skipped = -1;
        },
      ],
      [
        "pr 0",
        (r) => {
          r.fix.pr = 0;
        },
      ],
      [
        "candidate pr 0",
        (r) => {
          r.likely[0].pr = 0;
        },
      ],
      [
        "short base sha",
        (r) => {
          r.fix.base = "a".repeat(39);
        },
      ],
      [
        "short head sha",
        (r) => {
          r.fix.head = "b".repeat(39);
        },
      ],
      [
        "short candidate sha",
        (r) => {
          r.likely[0].sha = "c".repeat(39);
        },
      ],
      [
        "wrong v",
        (r) => {
          (r as { v: number }).v = 2;
        },
      ],
      [
        "wrong order",
        (r) => {
          (r.computed as { order: string }).order = "other";
        },
      ],
      [
        "unknown graph",
        (r) => {
          (r.computed as { graph: string }).graph = "x";
        },
      ],
      [
        "unknown match",
        (r) => {
          (r.likely[0] as { match: string }).match = "x";
        },
      ],
      [
        "unknown blame mode",
        (r) => {
          (r.blame as { mode: string }).mode = "x";
        },
      ],
      [
        "unknown fix kind",
        (r) => {
          (r.fix as { kind: string }).kind = "x";
        },
      ],
      [
        "fractional merged_at",
        (r) => {
          r.likely[0].merged_at = "2026-10-02T09:14:02.000Z";
        },
      ],
      [
        "offset merged_at",
        (r) => {
          r.likely[0].merged_at = "2026-10-02T09:14:02+02:00";
        },
      ],
      [
        "fractional fix date",
        (r) => {
          r.fix.date = "2026-11-20T10:30:00.5Z";
        },
      ],
      [
        "offset fix date",
        (r) => {
          r.fix.date = "2026-11-20T10:30:00+01:00";
        },
      ],
      [
        "range fix without head",
        (r) => {
          r.fix = { ...r.fix, kind: "range", head: null };
        },
      ],
      [
        "fractional fix pr",
        (r) => {
          r.fix.pr = 1.5;
        },
      ],
      [
        "fractional blame lines",
        (r) => {
          if (r.likely[0].blame) r.likely[0].blame.lines = 1.5;
        },
      ],
      [
        "fractional adjacent_lines",
        (r) => {
          if (r.likely[0].blame) r.likely[0].blame.adjacent_lines = 1.5;
        },
      ],
      [
        "fractional hop",
        (r) => {
          r.likely[0].hop = 1.5;
        },
      ],
      [
        "fractional target line",
        (r) => {
          r.targets[0].line = 1.5;
        },
      ],
      [
        "fractional targets_total",
        (r) => {
          r.targets_total = 1.5;
        },
      ],
      [
        "fractional fixed_lines",
        (r) => {
          r.blame.fixed_lines = 1.5;
        },
      ],
      [
        "fractional blamed_lines",
        (r) => {
          r.blame.blamed_lines = 1.5;
        },
      ],
      [
        "fractional candidates_total",
        (r) => {
          r.candidates_total = 5.5;
        },
      ],
      [
        "fractional context direct",
        (r) => {
          r.context = { direct: 1.5, potential: 0 };
        },
      ],
      [
        "fractional context potential",
        (r) => {
          r.context = { direct: 0, potential: 1.5 };
        },
      ],
      [
        "fractional history_skipped",
        (r) => {
          r.limits.history_skipped = 1.5;
        },
      ],
      [
        "unknown key in via",
        (r) => {
          r.likely[0].via[0] = { name: "n", path: "p", extra: 1 } as never;
        },
      ],
      [
        "unknown key in target",
        (r) => {
          Object.assign(r.targets[0], { extra: 1 });
        },
      ],
      [
        "unknown key in blame",
        (r) => {
          Object.assign(r.blame, { extra: 1 });
        },
      ],
      [
        "unknown key in candidate blame",
        (r) => {
          Object.assign(r.likely[0].blame ?? {}, { extra: 1 });
        },
      ],
      [
        "unknown key in context",
        (r) => {
          r.context = { direct: 0, potential: 0, extra: 1 } as never;
        },
      ],
      [
        "unknown key in limits",
        (r) => {
          Object.assign(r.limits, { extra: 1 });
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
    it("a range fix needs head", () => {
      const r = noLikely();
      expect(r.fix.kind).toBe("range");
      expect(ok(r)).toBe(true);
      r.fix.head = null;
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
    it("candidates_total is not negative even with nothing listed", () => {
      const r = noLikely();
      r.possible = [];
      r.candidates_total = -1;
      expect(ok(r)).toBe(false);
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
    it("reports a duplicate at the duplicate's own index", () => {
      const r = full();
      r.possible[1] = clone(r.possible[0]);
      const res = BugOriginReportSchema.safeParse(r);
      expect(res.success ? [] : res.error.issues.map((i) => i.path.join("."))).toContain("possible.1.key");
    });
  });

  describe("key pattern", () => {
    /** True when the key regex itself (not a refinement) flags the key. */
    const regexRejects = (key: string) => {
      const res = CandidateSchema.safeParse({ ...full().likely[0], key });
      return !res.success && res.error.issues.some((i) => i.path[0] === "key" && i.code === "invalid_format");
    };
    it("rejects pr:0, pr:07, an uppercase sha and a 39-character sha", () => {
      for (const key of [
        "pr:0",
        "pr:07",
        `sha:${"A".repeat(40)}`,
        `sha:${"a".repeat(39)}`,
        `sha:${"a".repeat(41)}`,
      ])
        expect(regexRejects(key), key).toBe(true);
    });
    it("accepts pr:N and sha:<40 hex> as far as the regex goes", () => {
      for (const key of ["pr:1", "pr:97", "pr:1000", `sha:${"a".repeat(40)}`])
        expect(regexRejects(key), key).toBe(false);
      expect(CandidateSchema.safeParse(full().likely[0]).success).toBe(true);
      const c = { ...full().likely[0], key: `sha:${"c".repeat(40)}`, pr: null, sha: "c".repeat(40) };
      expect(CandidateSchema.safeParse(c).success).toBe(true);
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
