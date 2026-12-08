import { type BugOriginReport, type Candidate, canonicalReportJson } from "@codeplumb/protocol";
import { describe, expect, it } from "vitest";
import { capReport, compareCandidates, MAX_REPORT_BYTES, rankCandidates } from "./rank.js";

let counter = 0;
/** A candidate with no evidence; each call gets a fresh pull request number and sha unless given. */
function cand(over: Partial<Candidate> & { share?: number | null; lines?: number } = {}): Candidate {
  const { share, lines, ...rest } = over;
  counter += 1;
  const pr = rest.pr === undefined ? 1000 + counter : rest.pr;
  const sha = rest.sha ?? counter.toString(16).padStart(40, "0");
  const blame =
    rest.blame !== undefined
      ? rest.blame
      : share === undefined || share === null
        ? null
        : { lines: lines ?? 1, share, adjacent_lines: 0 };
  return {
    key: pr === null ? `sha:${sha}` : `pr:${pr}`,
    pr,
    sha,
    untrusted_title: "A change",
    merged_at: "2026-01-01T00:00:00Z",
    age_days: 10,
    match: null,
    hop: null,
    via: [],
    ...rest,
    blame,
  };
}

const keysOf = (r: { likely: Candidate[]; possible: Candidate[] }) =>
  [...r.likely, ...r.possible].map((c) => c.key);
const order = (cs: Candidate[]) => [...cs].sort(compareCandidates).map((c) => c.key);

function deepFreeze<T>(v: T): T {
  if (v !== null && typeof v === "object" && !Object.isFrozen(v)) {
    Object.freeze(v);
    for (const x of Object.values(v)) deepFreeze(x);
  }
  return v;
}

describe("compareCandidates", () => {
  it("(a) a higher blame share beats every other key", () => {
    const high = cand({ share: 0.6, match: null, hop: 3, merged_at: "2020-01-01T00:00:00Z", pr: 900 });
    const low = cand({ share: 0.5, match: "changed", hop: 0, merged_at: "2026-06-01T00:00:00Z", pr: 1 });
    expect(order([low, high])).toEqual([high.key, low.key]);
  });

  it("(b) with equal share: changed, direct, potential, file, then none", () => {
    const none = cand({ share: 0.2 });
    const file = cand({ share: 0.2, match: "file", hop: 0 });
    const potential = cand({ share: 0.2, match: "potential", hop: 2 });
    const direct = cand({ share: 0.2, match: "direct", hop: 1 });
    const changed = cand({ share: 0.2, match: "changed", hop: 0 });
    expect(order([none, file, potential, direct, changed])).toEqual(
      [changed, direct, potential, file, none].map((c) => c.key),
    );
  });

  it("(c) with equal share and match: lower hop first, no hop last", () => {
    const h3 = cand({ share: 0.2, match: "potential", hop: 3 });
    const none = cand({ share: 0.2, match: "potential", hop: null });
    const h2 = cand({ share: 0.2, match: "potential", hop: 2 });
    expect(order([none, h3, h2])).toEqual([h2.key, h3.key, none.key]);
  });

  it("(d) then the newer merge first", () => {
    const old = cand({ merged_at: "2025-12-31T23:59:59Z", pr: 1 });
    const newer = cand({ merged_at: "2026-01-01T00:00:00Z", pr: 2 });
    const newest = cand({ merged_at: "2026-01-01T00:00:01Z", pr: 3 });
    expect(order([old, newer, newest])).toEqual([newest.key, newer.key, old.key]);
  });

  it("(e) then the lower pull request number first, none last", () => {
    const p5 = cand({ pr: 5 });
    const p20 = cand({ pr: 20 });
    const noPr = cand({ pr: null });
    expect(order([noPr, p20, p5])).toEqual([p5.key, p20.key, noPr.key]);
  });

  it("(f) then the lower sha first", () => {
    const a = cand({ pr: null, sha: "a".repeat(40) });
    const b = cand({ pr: null, sha: "b".repeat(40) });
    const c = cand({ pr: null, sha: `a${"0".repeat(39)}` });
    expect(order([b, a, c])).toEqual([c.key, a.key, b.key]);
  });

  it("(g) a null blame counts as share 0", () => {
    const zero = cand({ blame: { lines: 0, share: 0, adjacent_lines: 0 }, pr: 7 });
    const none = cand({ blame: null, pr: 7 + 1 });
    const some = cand({ share: 0.001, pr: 99 });
    expect(order([none, zero, some])).toEqual([some.key, zero.key, none.key]);
  });

  it("falls back to the key when two candidates share a sha", () => {
    const sha = "d".repeat(40);
    const x = cand({ sha, pr: 8 });
    const y = cand({ sha, pr: 9 });
    expect(order([y, x])).toEqual([x.key, y.key]);
  });
});

describe("rankCandidates sections", () => {
  it("puts ranks 1 and 2 in likely and the rest in possible, in sort order", () => {
    const cs = [cand({ share: 0.1 }), cand({ share: 0.5 }), cand({ share: 0.3 }), cand({ share: 0.2 })];
    const r = rankCandidates(cs);
    expect(r.likely.map((c) => c.blame?.share)).toEqual([0.5, 0.3]);
    expect(r.possible.map((c) => c.blame?.share)).toEqual([0.2, 0.1]);
    expect(r.candidates_total).toBe(4);
    expect(r.truncated).toBe(false);
    expect(r.no_likely_reason).toBeNull();
  });

  it("(h) rank 1 with no blamed lines and a potential match goes to possible; rank 2 with blame stays likely", () => {
    const first = cand({ blame: { lines: 0, share: 0.9, adjacent_lines: 0 }, match: "potential", hop: 2 });
    const second = cand({ share: 0.5, lines: 3 });
    const third = cand({ share: 0.4, lines: 2 });
    const r = rankCandidates([third, second, first]);
    expect(r.likely.map((c) => c.key)).toEqual([second.key]);
    expect(r.possible.map((c) => c.key)).toEqual([first.key, third.key]);
    expect(r.no_likely_reason).toBeNull();
  });

  it("a candidate at rank 3 or lower is never likely, even with strong evidence", () => {
    const a = cand({ share: 0.5 });
    const b = cand({ share: 0.4 });
    const c = cand({ share: 0.3, match: "changed", hop: 0 });
    const r = rankCandidates([c, b, a]);
    expect(r.likely.map((x) => x.key)).toEqual([a.key, b.key]);
    expect(r.possible.map((x) => x.key)).toEqual([c.key]);
  });

  it("(i) rank 1 with a file match and no blame stays likely", () => {
    const file = cand({ blame: null, match: "file", hop: 0 });
    const r = rankCandidates([file]);
    expect(r.likely.map((c) => c.key)).toEqual([file.key]);
    expect(r.possible).toEqual([]);
    expect(r.no_likely_reason).toBeNull();
  });

  it("a changed match with no blame is likely; direct with no blame is not", () => {
    const changed = cand({ match: "changed", hop: 0 });
    const direct = cand({ match: "direct", hop: 1 });
    const r = rankCandidates([direct, changed]);
    expect(r.likely.map((c) => c.key)).toEqual([changed.key]);
    expect(r.possible.map((c) => c.key)).toEqual([direct.key]);
  });

  it("(j) no candidates gives no_candidates; candidates and no likely give weak_evidence", () => {
    expect(rankCandidates([])).toEqual({
      likely: [],
      possible: [],
      candidates_total: 0,
      truncated: false,
      no_likely_reason: "no_candidates",
    });
    const weak = rankCandidates([cand({ match: "potential", hop: 2 }), cand({ match: "direct", hop: 1 })]);
    expect(weak.likely).toEqual([]);
    expect(weak.possible).toHaveLength(2);
    expect(weak.no_likely_reason).toBe("weak_evidence");
  });

  it("(k) 40 candidates give 2 likely and 28 possible, truncated, with the total kept", () => {
    const cs = Array.from({ length: 40 }, (_, i) => cand({ share: (i + 1) / 100 }));
    const r = rankCandidates(cs);
    expect(r.likely).toHaveLength(2);
    expect(r.possible).toHaveLength(28);
    expect(r.truncated).toBe(true);
    expect(r.candidates_total).toBe(40);
    expect(r.possible.at(-1)?.blame?.share).toBe(0.11);
  });

  it("exactly 30 candidates are not truncated", () => {
    const r = rankCandidates(Array.from({ length: 30 }, (_, i) => cand({ share: (i + 1) / 100 })));
    expect(r.possible).toHaveLength(28);
    expect(r.truncated).toBe(false);
  });

  it("(l) a duplicate key throws", () => {
    const a = cand({ pr: 5 });
    const b = cand({ pr: 5, sha: "e".repeat(40) });
    expect(() => rankCandidates([a, cand(), b])).toThrow("duplicate candidate key: pr:5");
  });

  it("(m) does not mutate its input", () => {
    const cs = deepFreeze([cand({ share: 0.1 }), cand({ share: 0.9 }), cand({ share: 0.5 })]);
    const before = JSON.stringify(cs);
    expect(() => rankCandidates(cs)).not.toThrow();
    expect(JSON.stringify(cs)).toBe(before);
  });
});

describe("determinism", () => {
  /** A small seeded generator (mulberry32), so the shuffles are the same on every run. */
  function prng(seed: number): () => number {
    let a = seed >>> 0;
    return () => {
      a = (a + 0x6d2b79f5) >>> 0;
      let t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  function shuffled<T>(xs: readonly T[], rnd: () => number): T[] {
    const out = [...xs];
    for (let i = out.length - 1; i > 0; i--) {
      const j = Math.floor(rnd() * (i + 1));
      [out[i], out[j]] = [out[j] as T, out[i] as T];
    }
    return out;
  }

  it("gives one result for 200 shuffles of 9 candidates that tie on every key level", () => {
    const t = "2026-03-03T03:03:03Z";
    const set = [
      // tie on share, match, hop, time, pr: only the sha differs
      cand({ share: 0.4, match: "changed", hop: 0, merged_at: t, pr: null, sha: "1".repeat(40) }),
      cand({ share: 0.4, match: "changed", hop: 0, merged_at: t, pr: null, sha: "2".repeat(40) }),
      // tie on share, match, hop, time: pr differs
      cand({ share: 0.4, match: "changed", hop: 0, merged_at: t, pr: 30 }),
      cand({ share: 0.4, match: "changed", hop: 0, merged_at: t, pr: 31 }),
      // tie on share, match, hop: time differs
      cand({ share: 0.4, match: "changed", hop: 0, merged_at: "2026-03-04T00:00:00Z", pr: 40 }),
      // tie on share, match: hop differs
      cand({ share: 0.4, match: "changed", hop: 1, merged_at: t, pr: 41 }),
      // tie on share: match differs
      cand({ share: 0.4, match: "direct", hop: 1, merged_at: t, pr: 42 }),
      // different share, and two with no blame at all
      cand({ share: 0.1, match: "potential", hop: 2, merged_at: t, pr: 50 }),
      cand({ blame: null, match: null, hop: null, merged_at: t, pr: 51 }),
    ];
    const expected = rankCandidates(set);
    expect(expected.likely).toHaveLength(2);
    expect(expected.possible).toHaveLength(7);
    const rnd = prng(20261208);
    for (let i = 0; i < 200; i++) {
      expect(rankCandidates(shuffled(set, rnd))).toEqual(expected);
    }
    expect(keysOf(expected)).toHaveLength(9);
  });
});

describe("capReport", () => {
  const sha = (n: number) => n.toString(16).padStart(40, "0");
  /** A valid report whose 28 possible candidates carry long titles and long paths. */
  function bigReport(): BugOriginReport {
    const long = (i: number): Candidate => ({
      key: `pr:${i}`,
      pr: i,
      sha: sha(i),
      untrusted_title: "t".repeat(200),
      merged_at: "2026-01-01T00:00:00Z",
      age_days: 5,
      blame: { lines: 1, share: 0.01, adjacent_lines: 0 },
      match: "potential",
      hop: 2,
      via: [1, 2, 3].map((n) => ({ name: "n".repeat(200), path: `${"p".repeat(490)}${n}` })),
    });
    const all = Array.from({ length: 30 }, (_, i) => long(i + 1));
    return {
      v: 1,
      fix: {
        kind: "range",
        pr: null,
        base: sha(900),
        head: sha(901),
        date: "2026-02-01T00:00:00Z",
        untrusted_title: null,
      },
      targets: [],
      targets_total: 0,
      target_files: [],
      blame: { mode: "changed", fixed_lines: 3, blamed_lines: 3 },
      likely: all.slice(0, 2),
      possible: all.slice(2),
      candidates_total: 30,
      truncated: false,
      no_likely_reason: null,
      context: null,
      limits: { history_skipped: 0 },
      computed: { cli_version: "0.0.0", graph: "none", order: "blame-history-v1" },
    };
  }
  const bytes = (r: BugOriginReport) => new TextEncoder().encode(canonicalReportJson(r)).length;

  it("cuts a report that is too large from the end of possible and marks it truncated", () => {
    const report = bigReport();
    expect(bytes(report)).toBeGreaterThan(MAX_REPORT_BYTES);
    const capped = capReport(report);
    expect(bytes(capped)).toBeLessThanOrEqual(MAX_REPORT_BYTES);
    expect(capped.truncated).toBe(true);
    expect(capped.possible.length).toBeLessThan(28);
    expect(capped.possible).toEqual(report.possible.slice(0, capped.possible.length));
    expect(capped.likely).toEqual(report.likely);
    expect(capped.candidates_total).toBe(30);
    // one more entry would not have fit
    expect(
      bytes({ ...capped, possible: report.possible.slice(0, capped.possible.length + 1) }),
    ).toBeGreaterThan(MAX_REPORT_BYTES);
  });

  it("measures UTF-8 bytes, not characters", () => {
    const report = bigReport();
    for (const c of report.possible) c.untrusted_title = "é".repeat(200);
    for (const c of report.possible) for (const v of c.via) v.path = "中".repeat(490);
    const capped = capReport(report);
    expect(bytes(capped)).toBeLessThanOrEqual(MAX_REPORT_BYTES);
    expect(capped.truncated).toBe(true);
  });

  it("returns a small report unchanged", () => {
    const report = bigReport();
    report.possible = report.possible.slice(0, 3);
    report.candidates_total = 5;
    const capped = capReport(report);
    expect(capped).toEqual(report);
    expect(capped.truncated).toBe(false);
  });

  it("keeps truncated true on a small report that was already cut by the entry cap", () => {
    const report = bigReport();
    report.possible = report.possible.slice(0, 3);
    report.truncated = true;
    expect(capReport(report).truncated).toBe(true);
  });

  it("cuts target files, targets and then via when no possible cause is left to drop", () => {
    const report = bigReport();
    const heavy = report.possible.slice(0, 2);
    report.likely = heavy;
    report.possible = [];
    report.candidates_total = 2;
    report.target_files = Array.from(
      { length: 20 },
      (_, i) => `${"f".repeat(490)}${String(i).padStart(2, "0")}`,
    );
    report.targets = Array.from({ length: 20 }, (_, i) => ({
      id: `${"i".repeat(490)}${String(i).padStart(2, "0")}`,
      name: "n".repeat(200),
      path: `${"p".repeat(490)}${String(i).padStart(2, "0")}`,
      line: i + 1,
    }));
    report.targets_total = 25;
    expect(bytes(report)).toBeGreaterThan(MAX_REPORT_BYTES);
    const capped = capReport(report);
    expect(bytes(capped)).toBeLessThanOrEqual(MAX_REPORT_BYTES);
    expect(capped.truncated).toBe(true);
    expect(capped.targets_total).toBe(25);
    expect(capped.likely.map((c) => c.key)).toEqual(heavy.map((c) => c.key));
    // target files go first, from the end, and only as far as needed
    expect(capped.target_files).toEqual(report.target_files.slice(0, capped.target_files.length));
    expect(capped.target_files.length).toBeLessThan(20);
    expect(capReport(report)).toEqual(capped);
  });
});
